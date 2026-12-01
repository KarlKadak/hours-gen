export type RoundMode = "keep" | "standard" | "down" | "up";
export type RoundInt = 5 | 10 | 15 | 30 | 60;
export type DisplayMode = "decimal" | "hhmm";

export interface HolidayEntry {
  date: string;
  end_date: string | null;
  title: string;
  notes: string | null;
  kind: string;
  kind_id: string;
}

export interface TargetHoursConfig {
  workingDays: number;
  workload: number; // 0-1, where 1 = 100% = 8h/day
  holidays: number;
  vacationDays: number;
  shortenedDays: number;
  holidayDates: string[];    // "YYYY-MM-DD"
  shortenedDates: string[];  // "YYYY-MM-DD"
  vacationDates: string[];   // "YYYY-MM-DD"
  // Days with no work available. They stay in the target and count as worked
  // for idleCredit of a full day, or for what was logged if that is more.
  idleDates: string[];       // "YYYY-MM-DD"
  idleCredit: number; // 0-1, share of a full day an idle day is credited as
  month: number; // 1-12
  year: number;
}

// Marker positions (whole percents) on the two progress bars in the Target card.
export interface ProgressTargets {
  completion: number;
  onTrack: number;
}

export interface ProjectExportData {
  projectName: string;
  clientName: string;
}

export interface StoredProjectMapping {
  projectName: string;
  clientName: string;
  lastExported: string; // ISO 8601 datetime
}

export interface SubEntry {
  description: string;
  duration: number;
  startTime?: string;
}

export interface TimeEntry {
  [key: string]: string | number | SubEntry[];
  "Project": string;
  "Description": string;
  "Start Date": string;
  "Duration (decimal)": number;
}

export type ProjectData = Record<string, TimeEntry[]>;

// "cloud" is Atlassian-hosted Jira (v3 API, account IDs, ADF comments).
// "server" is self-hosted Jira Server / Data Center (v2 API, plain-string
// comments, authors matched by email). Missing means cloud.
export type JiraHosting = "cloud" | "server";

// How the Jira API token field is sent. "basic" puts it in a Basic auth
// header as the password. "pat" sends it as a Bearer token, which is what
// Jira Server / Data Center personal access tokens require.
export type JiraAuthMode = "basic" | "pat";

export interface JiraCredential {
  id: string;
  name: string;
  type: "tempo" | "apptime";
  hosting?: JiraHosting;
  authMode?: JiraAuthMode;
  jiraDomain: string;
  jiraEmail: string;
  // Basic auth username when it differs from the email (Server / DC only).
  jiraUsername?: string;
  jiraApiToken: string;
  tempoApiToken: string;
  // Required for cloud, unused for server.
  atlassianAccountId: string;
  azureAdProxy?: boolean;
}

export interface EncryptedCredentialStore {
  salt: string;
  iv: string;
  data: string;
}

// The full decrypted contents of the master-password vault: Jira credentials
// plus optional API keys for Clockify (pulling time entries) and Tooru
// (exporting hours).
export interface VaultData {
  credentials: JiraCredential[];
  clockifyApiKey?: string;
  tooruApiKey?: string;
}

export type ExportStatus =
  | "pending"
  | "in_progress"
  | "created"
  | "updated"
  | "skipped"
  | "error";

export interface JiraExportEntry {
  date: string;
  issueKey: string;
  hours: number;
  description: string;
  status: ExportStatus;
  error?: string;
}

// Which Tooru project (and optionally phase) a source project's hours go to.
// Keyed by the source project name as it appears in the loaded data. A null
// projectId means the project is deliberately left out of Tooru exports.
export interface TooruProjectMapping {
  projectId: number | null;
  phaseName: string;
  lastExported: string; // ISO 8601 datetime
}

export interface TooruExportEntry {
  sourceProject: string;
  date: string; // DD/MM/YYYY, as shown in the tables
  logDate: string; // YYYY-MM-DD, as Tooru wants it
  projectId: number;
  phaseName: string;
  taskId: string | null;
  description: string;
  hours: number; // at most two decimals
  status: ExportStatus;
  error?: string;
}

export interface JiraExportState {
  isExporting: boolean;
  currentIndex: number;
  totalEntries: number;
  entries: JiraExportEntry[];
  successCount: number;
  failCount: number;
}