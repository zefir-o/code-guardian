export interface WebServer {
  listen(port: number): Promise<void>;
  close(): Promise<void>;
}
