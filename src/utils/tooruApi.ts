import { TimeEntry, TooruExportEntry, TooruProjectMapping } from "../types";
import { getEntryComment } from "./data";
import { extractIssueKey } from "./jiraApi";
import { proxyFetch } from "./proxy";

// Tooru (HASS) employee API. Every call carries a personal API token created
// on the "Minu profiil" page. Success bodies are wrapped as { data: ... } and
// errors as { error: "<Estonian message>", code: "<CODE>" }.
export const TOORU_API_BASE = "https://tooru.datanor.ee/api/v1";

export interface TooruProject {
  id: number;
  name: string;
  client: { id: number; name: string };
  isJiraOnly: boolean;
  phases: string[];
}

export interface TooruTimelog {
  id: number;
  employeeId: number;
  projectId: number;
  logDate: string;
  hours: number;
  aiHours: number | null;
  phaseName: string;
  taskId: string | null;
  description: string | null;
  isJiraImported: boolean;
}

type TooruResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

async function tooruRequest<T>(
  apiKey: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
): Promise<TooruResult<T>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await proxyFetch(`${TOORU_API_BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 204) {
    return { ok: true, data: undefined as T };
  }

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return {
      ok: false,
      status: response.status,
      error: `Unexpected non-JSON response (HTTP ${response.status})`,
    };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, status: response.status, error: "Malformed JSON response" };
  }

  if (!response.ok) {
    const err = parsed as { error?: string; message?: string };
    return {
      ok: false,
      status: response.status,
      error: err.error || err.message || `HTTP ${response.status}`,
    };
  }

  return { ok: true, data: (parsed as { data: T }).data };
}

export async function fetchTooruProjects(apiKey: string): Promise<TooruProject[]> {
  const result = await tooruRequest<TooruProject[]>(apiKey, "GET", "/projects");
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

// Own timelogs in an inclusive date range (YYYY-MM-DD). The API caps a range
// at 366 days, which a single export never exceeds.
export async function fetchTooruTimelogs(
  apiKey: string,
  from: string,
  to: string
): Promise<TooruTimelog[]> {
  const result = await tooruRequest<TooruTimelog[]>(
    apiKey,
    "GET",
    `/timelogs?from=${from}&to=${to}`
  );
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

// --- Building the rows to export ---

// Convert DD/MM/YYYY to YYYY-MM-DD
function toISODate(dateStr: string): string {
  const [day, month, year] = dateStr.split("/");
  return `${year}-${month}-${day}`;
}

function roundHours(hours: number): number {
  return Math.round(hours * 100) / 100;
}

// Tooru stores the task id separately, so drop a leading issue key from the
// description and append the bracket comments the same way the CSV export
// does. A row that is nothing but an issue key keeps the comment as its text.
function buildDescription(entry: TimeEntry, taskId: string | null): string {
  let base = (entry["Description"] as string) || "";
  if (taskId && base.startsWith(taskId)) {
    base = base.slice(taskId.length).replace(/^[\s:–-]+/, "");
  }
  base = base.trim();
  const comment = getEntryComment(entry);
  if (!comment) return base;
  return base ? `${base} [${comment}]` : comment;
}

// One Tooru timelog per merged row. Rows are already merged per description
// and date by groupAndMerge, so no further grouping is needed. Zero-hour rows
// are dropped since Tooru rejects them. Projects without a mapping, or mapped
// to nothing on purpose, are left out.
export function prepareTooruEntries(
  projects: Record<string, TimeEntry[]>,
  mappings: Record<string, TooruProjectMapping>
): TooruExportEntry[] {
  const rows: TooruExportEntry[] = [];

  for (const [sourceProject, entries] of Object.entries(projects)) {
    const mapping = mappings[sourceProject];
    if (!mapping || mapping.projectId === null) continue;
    const projectId = mapping.projectId;

    for (const entry of entries) {
      const hours = roundHours(entry["Duration (decimal)"] as number);
      if (hours <= 0) continue;

      const date = entry["Start Date"] as string;
      const taskId = extractIssueKey((entry["Description"] as string) || "");

      rows.push({
        sourceProject,
        date,
        logDate: toISODate(date),
        projectId,
        phaseName: mapping.phaseName,
        taskId,
        description: buildDescription(entry, taskId),
        hours,
        status: "pending",
      });
    }
  }

  rows.sort((a, b) => a.logDate.localeCompare(b.logDate));
  return rows;
}

// --- Create / update / skip against existing timelogs ---

// Identity of a timelog for matching an export row to what already exists:
// same project, day, task and text. Hours are what gets updated.
export function timelogMatchKey(t: {
  projectId: number;
  logDate: string;
  taskId: string | null;
  description: string | null;
}): string {
  return [
    t.projectId,
    t.logDate,
    (t.taskId ?? "").trim(),
    (t.description ?? "").trim(),
  ].join("|");
}

export function groupTimelogsByKey(
  timelogs: TooruTimelog[]
): Map<string, TooruTimelog[]> {
  const map = new Map<string, TooruTimelog[]>();
  for (const t of timelogs) {
    const key = timelogMatchKey(t);
    const list = map.get(key);
    if (list) list.push(t);
    else map.set(key, [t]);
  }
  return map;
}

export interface TooruExportResult {
  success: boolean;
  error?: string;
  wasUpdated?: boolean;
  wasSkipped?: boolean;
}

function hoursEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.005;
}

// Write one export row to Tooru. Mirrors the Jira flow: an identical existing
// timelog is skipped, a differing one is updated (extra duplicates deleted),
// otherwise a new one is created. Never throws on an API error.
export async function exportTooruTimelog(
  apiKey: string,
  row: TooruExportEntry,
  existing: TooruTimelog[]
): Promise<TooruExportResult> {
  // Rows imported from Jira cannot be touched via the API. Treat an identical
  // one as already done and anything else as a conflict to resolve in Jira.
  const jiraImported = existing.filter((t) => t.isJiraImported);
  if (jiraImported.length > 0) {
    if (jiraImported.some((t) => hoursEqual(t.hours, row.hours))) {
      return { success: true, wasSkipped: true };
    }
    return {
      success: false,
      error: "A Jira-imported timelog with different hours exists; fix it in Jira",
    };
  }

  if (existing.length > 0) {
    const [toKeep, ...toDelete] = existing;

    if (
      toDelete.length === 0 &&
      hoursEqual(toKeep.hours, row.hours) &&
      toKeep.phaseName === row.phaseName
    ) {
      return { success: true, wasSkipped: true };
    }

    for (const t of toDelete) {
      const del = await tooruRequest<void>(apiKey, "DELETE", `/timelogs/${t.id}`);
      if (!del.ok && del.status !== 404) {
        return { success: false, error: del.error };
      }
    }

    const patch: { hours?: number; phaseName?: string } = {};
    if (!hoursEqual(toKeep.hours, row.hours)) patch.hours = row.hours;
    if (toKeep.phaseName !== row.phaseName) patch.phaseName = row.phaseName;

    if (Object.keys(patch).length === 0) {
      // Only duplicates were removed, the kept row was already right
      return { success: true, wasUpdated: true };
    }

    const upd = await tooruRequest<TooruTimelog>(
      apiKey,
      "PATCH",
      `/timelogs/${toKeep.id}`,
      patch
    );
    if (!upd.ok) return { success: false, error: upd.error };
    return { success: true, wasUpdated: true };
  }

  const payload: {
    projectId: number;
    logDate: string;
    hours: number;
    phaseName?: string;
    taskId?: string;
    description?: string;
  } = {
    projectId: row.projectId,
    logDate: row.logDate,
    hours: row.hours,
  };
  if (row.phaseName) payload.phaseName = row.phaseName;
  if (row.taskId) payload.taskId = row.taskId;
  if (row.description) payload.description = row.description;

  const created = await tooruRequest<TooruTimelog>(apiKey, "POST", "/timelogs", payload);
  if (!created.ok) return { success: false, error: created.error };
  return { success: true, wasUpdated: false };
}
