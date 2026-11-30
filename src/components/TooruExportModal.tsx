import { FC, useEffect, useMemo, useRef, useState } from "react";
import {
  ExportStatus,
  TimeEntry,
  TooruExportEntry,
  TooruProjectMapping,
} from "../types";
import { Modal } from "./Modal";
import {
  TooruExportResult,
  TooruProject,
  TooruTimelog,
  exportTooruTimelog,
  fetchTooruProjects,
  fetchTooruTimelogs,
  groupTimelogsByKey,
  prepareTooruEntries,
  timelogMatchKey,
} from "../utils/tooruApi";

const CONCURRENCY = 4;

interface TooruExportModalProps {
  apiKey: string | null;
  // Source projects to export, each with its merged rows
  projects: Record<string, TimeEntry[]>;
  projectName: string;
  storedMappings: Record<string, TooruProjectMapping>;
  onSaveMappings: (mappings: Record<string, TooruProjectMapping>) => void;
  onClose: () => void;
  onManageCredentials: () => void;
}

// Draft of the per-source-project choice before export starts. projectId 0
// means nothing picked yet, null means "do not export this project".
interface MappingDraft {
  projectId: number | null;
  phaseName: string;
}

const SKIP_VALUE = "skip";

function draftSelectValue(draft: MappingDraft): string {
  if (draft.projectId === null) return SKIP_VALUE;
  return String(draft.projectId);
}

function parseSelectValue(value: string): number | null {
  if (value === SKIP_VALUE) return null;
  return Number(value);
}

export const TooruExportModal: FC<TooruExportModalProps> = ({
  apiKey,
  projects,
  projectName,
  storedMappings,
  onSaveMappings,
  onClose,
  onManageCredentials,
}) => {
  const [tooruProjects, setTooruProjects] = useState<TooruProject[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, MappingDraft>>(() => {
    const initial: Record<string, MappingDraft> = {};
    for (const source of Object.keys(projects)) {
      const stored = storedMappings[source];
      initial[source] = {
        projectId: stored ? stored.projectId : 0,
        phaseName: stored?.phaseName ?? "",
      };
    }
    return initial;
  });

  const [isExporting, setIsExporting] = useState(false);
  const [exportEntries, setExportEntries] = useState<TooruExportEntry[]>([]);
  const [currentMessage, setCurrentMessage] = useState("");
  const [stats, setStats] = useState({ created: 0, updated: 0, skipped: 0, fail: 0, total: 0 });
  const abortRef = useRef(false);

  // Load the Tooru project list once the modal opens with a key
  useEffect(() => {
    if (!apiKey) return;
    let cancelled = false;
    setLoadError(null);
    fetchTooruProjects(apiKey)
      .then((list) => {
        if (!cancelled) setTooruProjects(list);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "Failed to load Tooru projects");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiKey]);

  // A stored mapping may point at a project that is no longer active; drop it
  // so the user has to pick again instead of getting a 404 per row.
  useEffect(() => {
    if (!tooruProjects) return;
    setDrafts((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [source, draft] of Object.entries(prev)) {
        if (draft.projectId === 0 || draft.projectId === null) continue;
        const project = tooruProjects.find((p) => p.id === draft.projectId);
        if (!project || project.isJiraOnly) {
          next[source] = { projectId: 0, phaseName: "" };
          changed = true;
        } else if (draft.phaseName && !project.phases.includes(draft.phaseName)) {
          next[source] = { ...draft, phaseName: "" };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tooruProjects]);

  const projectsByClient = useMemo(() => {
    if (!tooruProjects) return [];
    const groups = new Map<number, { name: string; projects: TooruProject[] }>();
    for (const p of tooruProjects) {
      const g = groups.get(p.client.id);
      if (g) g.projects.push(p);
      else groups.set(p.client.id, { name: p.client.name, projects: [p] });
    }
    return Array.from(groups.values());
  }, [tooruProjects]);

  const mappingsForExport = useMemo(() => {
    const result: Record<string, TooruProjectMapping> = {};
    for (const [source, draft] of Object.entries(drafts)) {
      if (draft.projectId !== 0) {
        result[source] = {
          projectId: draft.projectId,
          phaseName: draft.phaseName,
          lastExported: storedMappings[source]?.lastExported ?? "",
        };
      }
    }
    return result;
  }, [drafts, storedMappings]);

  // Every project needs a decision: a Tooru project or an explicit skip
  const allDecided = Object.keys(projects).every(
    (s) => drafts[s] !== undefined && drafts[s].projectId !== 0
  );
  const skippedCount = Object.values(drafts).filter((d) => d.projectId === null).length;
  const plannedRows = useMemo(
    () => prepareTooruEntries(projects, mappingsForExport),
    [projects, mappingsForExport]
  );
  const totalHours = plannedRows.reduce((sum, r) => sum + r.hours, 0);

  const runExport = async () => {
    if (!apiKey) return;
    abortRef.current = false;
    setIsExporting(true);

    const rows = prepareTooruEntries(projects, mappingsForExport);
    setExportEntries(rows);
    setStats({ created: 0, updated: 0, skipped: 0, fail: 0, total: rows.length });

    try {
      // Phase 1: existing timelogs for the whole date range in one call
      setCurrentMessage("Fetching existing timelogs...");
      const dates = rows.map((r) => r.logDate).sort();
      let existingByKey = new Map<string, TooruTimelog[]>();
      if (dates.length > 0) {
        const existing = await fetchTooruTimelogs(apiKey, dates[0], dates[dates.length - 1]);
        existingByKey = groupTimelogsByKey(existing);
      }

      // Phase 2: write rows with bounded concurrency
      setCurrentMessage(`Exporting ${rows.length} timelogs...`);

      let created = 0;
      let updated = 0;
      let skipped = 0;
      let fail = 0;
      let nextIndex = 0;

      const setRowStatus = (idx: number, patch: Partial<TooruExportEntry>) =>
        setExportEntries((prev) =>
          prev.map((e, i) => (i === idx ? { ...e, ...patch } : e))
        );

      const worker = async () => {
        while (!abortRef.current) {
          const i = nextIndex++;
          if (i >= rows.length) return;

          const row = rows[i];
          setRowStatus(i, { status: "in_progress" });

          let result: TooruExportResult;
          try {
            result = await exportTooruTimelog(
              apiKey,
              row,
              existingByKey.get(timelogMatchKey(row)) ?? []
            );
          } catch (err) {
            result = {
              success: false,
              error: err instanceof Error ? err.message : "Unexpected error",
            };
          }

          if (result.success) {
            if (result.wasSkipped) {
              skipped++;
              setRowStatus(i, { status: "skipped" });
            } else if (result.wasUpdated) {
              updated++;
              setRowStatus(i, { status: "updated" });
            } else {
              created++;
              setRowStatus(i, { status: "created" });
            }
          } else {
            fail++;
            setRowStatus(i, { status: "error", error: result.error });
          }

          setStats({ created, updated, skipped, fail, total: rows.length });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker)
      );

      // Remember the choices so the next export of these projects is one click
      const now = new Date().toISOString();
      const saved: Record<string, TooruProjectMapping> = { ...storedMappings };
      for (const [source, mapping] of Object.entries(mappingsForExport)) {
        saved[source] = { ...mapping, lastExported: now };
      }
      onSaveMappings(saved);

      setCurrentMessage("");
    } catch (err) {
      setCurrentMessage(
        err instanceof Error ? err.message : "Export failed unexpectedly."
      );
    } finally {
      setIsExporting(false);
    }
  };

  const progressPercent =
    stats.total > 0
      ? Math.round(
          ((stats.created + stats.updated + stats.skipped + stats.fail) / stats.total) * 100
        )
      : 0;

  const isComplete = !isExporting && exportEntries.length > 0;
  const barColor = isComplete
    ? stats.fail > 0
      ? "var(--warning)"
      : "var(--success)"
    : "var(--accent)";

  const statusBadge = (status: ExportStatus, error?: string) => {
    switch (status) {
      case "in_progress":
        return <span className="badge badge-info animate-pulse">RUN</span>;
      case "created":
        return <span className="badge badge-success">NEW</span>;
      case "updated":
        return <span className="badge badge-warning">UPD</span>;
      case "skipped":
        return (
          <span className="badge badge-muted" title="Already up to date">
            SKIP
          </span>
        );
      case "error":
        return (
          <span className="badge badge-danger cursor-help" title={error}>
            ERR
          </span>
        );
      default:
        return <span className="text-[var(--text-faint)]">—</span>;
    }
  };

  const showSetup = !isExporting && exportEntries.length === 0;

  return (
    <Modal
      title={`Export to Tooru · ${projectName}`}
      onClose={isExporting ? undefined : onClose}
      size="lg"
    >
      {showSetup && (
        <div className="space-y-4">
          {!apiKey ? (
            <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] p-4">
              <p className="mb-3 text-sm text-[var(--warning)]">
                No Tooru API key configured.
              </p>
              <button onClick={onManageCredentials} className="btn btn-primary">
                Add API key
              </button>
            </div>
          ) : loadError ? (
            <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] p-4">
              <p className="mb-3 text-sm text-[var(--danger)]">{loadError}</p>
              <button onClick={onManageCredentials} className="btn btn-secondary">
                Manage connections
              </button>
            </div>
          ) : !tooruProjects ? (
            <p className="text-sm text-[var(--text-muted)]">Loading Tooru projects…</p>
          ) : (
            <>
              <p className="text-sm text-[var(--text-muted)]">
                Export <b className="text-[var(--text)]">{plannedRows.length}</b> entries
                ({totalHours.toFixed(2)} hours) to Tooru. Rows already in Tooru with the
                same task and text are updated or skipped.
                {skippedCount > 0 && (
                  <span className="text-[var(--warning)]">
                    {" "}
                    {skippedCount} project{skippedCount === 1 ? "" : "s"} marked as not exported.
                  </span>
                )}
              </p>

              <div className="space-y-3">
                {Object.keys(projects).map((source) => {
                  const draft = drafts[source];
                  const selected =
                    draft.projectId === null
                      ? undefined
                      : tooruProjects.find((p) => p.id === draft.projectId);
                  return (
                    <div
                      key={source}
                      className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] p-3"
                    >
                      <div className="mb-2 truncate text-sm font-medium" title={source}>
                        {source}
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div>
                          <label className="label" htmlFor={`tooru-project-${source}`}>
                            Tooru project
                          </label>
                          <select
                            id={`tooru-project-${source}`}
                            value={draftSelectValue(draft)}
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [source]: {
                                  projectId: parseSelectValue(e.target.value),
                                  phaseName: "",
                                },
                              }))
                            }
                            className="control w-full"
                          >
                            <option value="0">Select a project…</option>
                            <option value={SKIP_VALUE}>Not exported to Tooru</option>
                            {projectsByClient.map((group) => (
                              <optgroup key={group.name} label={group.name}>
                                {group.projects.map((p) => (
                                  <option key={p.id} value={p.id} disabled={p.isJiraOnly}>
                                    {p.name}
                                    {p.isJiraOnly ? " (Jira only)" : ""}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                        </div>
                        {selected && selected.phases.length > 0 && (
                          <div>
                            <label className="label" htmlFor={`tooru-phase-${source}`}>
                              Phase
                            </label>
                            <select
                              id={`tooru-phase-${source}`}
                              value={draft.phaseName}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [source]: { ...prev[source], phaseName: e.target.value },
                                }))
                              }
                              className="control w-full"
                            >
                              <option value="">No phase</option>
                              {selected.phases.map((phase) => (
                                <option key={phase} value={phase}>
                                  {phase}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            <button onClick={onManageCredentials} className="btn btn-ghost">
              Manage connections
            </button>
            <div className="flex gap-2">
              <button onClick={onClose} className="btn btn-secondary">
                Cancel
              </button>
              <button
                onClick={runExport}
                disabled={!apiKey || !tooruProjects || !allDecided || plannedRows.length === 0}
                className="btn btn-primary"
              >
                Start export
              </button>
            </div>
          </div>
        </div>
      )}

      {!showSetup && (
        <div>
          <div className="mb-4">
            <div className="mb-1.5 flex justify-between text-sm">
              <span>{isExporting ? "Exporting…" : "Export complete"}</span>
              <span className="num text-[var(--text-muted)]">{progressPercent}%</span>
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${progressPercent}%`, background: barColor }}
              />
            </div>
            {currentMessage && (
              <p className="mt-1.5 text-xs text-[var(--text-faint)]">{currentMessage}</p>
            )}
          </div>

          <div className="mb-4 flex flex-wrap gap-2 text-xs">
            <span className="badge badge-success">Created {stats.created}</span>
            <span className="badge badge-warning">Updated {stats.updated}</span>
            <span className="badge badge-muted">Skipped {stats.skipped}</span>
            <span className="badge badge-danger">Failed {stats.fail}</span>
            <span className="badge badge-muted">Total {stats.total}</span>
          </div>

          <div className="mb-4 max-h-64 overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--border)]">
            <table className="data-table">
              <thead className="sticky top-0 bg-[var(--surface-2)]">
                <tr>
                  <th>Status</th>
                  <th>Date</th>
                  <th>Task</th>
                  <th>Description</th>
                  <th className="text-right">Hours</th>
                </tr>
              </thead>
              <tbody>
                {exportEntries.map((entry, idx) => (
                  <tr key={idx}>
                    <td>{statusBadge(entry.status, entry.error)}</td>
                    <td className="num whitespace-nowrap text-[var(--text-muted)]">
                      {entry.date}
                    </td>
                    <td className="whitespace-nowrap">{entry.taskId ?? ""}</td>
                    <td className="max-w-48 truncate text-[var(--text-muted)]" title={entry.description}>
                      {entry.description}
                    </td>
                    <td className="num text-right">{entry.hours.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex justify-end">
            {isExporting ? (
              <button onClick={() => { abortRef.current = true; }} className="btn btn-danger">
                Abort
              </button>
            ) : (
              <button onClick={onClose} className="btn btn-primary">
                Close
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
};
