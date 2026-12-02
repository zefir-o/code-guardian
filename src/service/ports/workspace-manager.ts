export interface ScanWorkspace {
  root: string;
  cloneDir: string;
  reportPath: string;
}

export interface WorkspaceManager {
  prepare(scanId: string): Promise<ScanWorkspace>;
  cleanup(workspace: ScanWorkspace): Promise<void>;
}
