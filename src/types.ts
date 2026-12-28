export type WcagLevel = 'A' | 'AA' | 'AAA';

export interface AuditBaseInput {
  /** Add the list of passed rules to the output. Default: false (the output has the pass count only). */
  include_passes?: boolean;
  wcag_level?: WcagLevel;
  include_selectors?: string[];
  exclude_selectors?: string[];
}

export interface AuditUrlInput extends AuditBaseInput, PageLoadInput {
  url: string;
  viewport?: ViewportName;
}

export interface AuditHtmlInput extends AuditBaseInput {
  html: string;
}

export interface GetRulesInput {
  tags?: string[] | string;
}

export interface FormattedNode {
  html: string;
  target: string[];
  failureSummary?: string;
}

export interface FormattedRule {
  id: string;
  impact?: 'critical' | 'serious' | 'moderate' | 'minor';
  description: string;
  help: string;
  helpUrl: string;
  tags?: string[];
  nodes: FormattedNode[];
}

export interface FormattedResult {
  summary: {
    violations: number;
    passes: number;
    incomplete: number;
    inapplicable: number;
  };
  violations: FormattedRule[];
  passes: FormattedRule[];
  incomplete: FormattedRule[];
}

export interface AxeRuleSummary {
  id: string;
  description: string;
  help: string;
  helpUrl: string;
  tags: string[];
}

export type ViewportName = 'desktop' | 'mobile';
export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
export type Impact = 'critical' | 'serious' | 'moderate' | 'minor';

export interface PageLoadInput {
  storage_state?: string;
  /** Keys to set in localStorage for the target origin before the app loads. */
  local_storage?: Record<string, string>;
  wait_for?: string;
  wait_until?: WaitUntil;
  settle_ms?: number;
  timeout_ms?: number;
  login_pattern?: string;
  busy_selector?: string;
}

export interface NavigationResult {
  requestedUrl: string;
  finalUrl: string;
  httpStatus: number | null;
  redirected: boolean;
  loginRedirect: boolean;
  /** False when settle_ms passed before the page stopped loading. The scan may have missed content. */
  settled: boolean;
  /** What was still loading when settle_ms passed. Only present when settled is false. */
  stillLoading?: string[];
}

export interface AuditRoutesInput extends AuditBaseInput, PageLoadInput {
  base_url: string;
  routes: string[];
  viewports?: ViewportName[];
  concurrency?: number;
  max_routes?: number;
  time_budget_ms?: number;
  report_dir?: string;
}

export interface DiscoverRoutesInput extends PageLoadInput {
  base_url: string;
  start_paths?: string[];
  follow_links?: boolean;
  max_pages?: number;
  path_prefixes?: string[];
  exclude_patterns?: string[];
  time_budget_ms?: number;
}

export type PageScanStatus = 'scanned' | 'login_redirect' | 'error';

export interface PageScanSummary {
  route: string;
  viewport: ViewportName;
  status: PageScanStatus;
  final_url?: string;
  redirected?: boolean;
  http_status?: number | null;
  violations?: number;
  /** False when settle_ms passed before the page stopped loading. */
  settled?: boolean;
  /** What was still loading when settle_ms passed. Only present when settled is false. */
  still_loading?: string[];
  error?: string;
}

export interface AggregatedNode {
  target: string;
  html: string;
  failure_summary?: string;
  pages: string[];
}

export interface AggregatedRule {
  id: string;
  impact?: Impact;
  help: string;
  help_url: string;
  wcag: string[];
  page_count: number;
  element_count: number;
  nodes: AggregatedNode[];
}

export interface RouteScanReport {
  base_url: string;
  generated_at: string;
  wcag_level: WcagLevel;
  viewports: ViewportName[];
  stopped_reason?: string;
  summary: {
    routes_requested: number;
    pages_planned: number;
    pages_scanned: number;
    /** Scanned pages that were still loading when settle_ms passed. */
    pages_not_settled: number;
    login_redirects: number;
    errors: number;
    routes_skipped: number;
    routes_not_reached: number;
    rules_failed: number;
    unique_issues: number;
    issues_by_impact: Record<Impact, number>;
  };
  rules: AggregatedRule[];
  needs_review: { id: string; help: string; help_url: string; page_count: number }[];
  pages: PageScanSummary[];
  skipped_routes: { route: string; reason: string }[];
  not_reached_routes: string[];
  report_files?: { json: string; markdown: string };
}

export interface DiscoveredRoute {
  path: string;
  sources: ('start' | 'router' | 'link')[];
  router_name?: string;
  /** The path with record IDs replaced by :id, when it has any. */
  template?: string;
  /** Other paths with the same template that were found and not opened. */
  similar_count?: number;
}

export interface RouteDiscoveryReport {
  base_url: string;
  stopped_reason?: string;
  routes: DiscoveredRoute[];
  dynamic_routes: { path: string; router_name?: string }[];
  redirect_routes: string[];
  visited: { path: string; final_url?: string; login_redirect?: boolean; error?: string }[];
  excluded_paths: string[];
  not_visited: string[];
}
