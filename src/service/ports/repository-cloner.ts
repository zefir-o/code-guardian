export interface CloneRepositoryInput {
  scanId: string;
  repositoryUrl: string;
  destination: string;
  signal?: AbortSignal;
}

export interface RepositoryCloner {
  clone(input: CloneRepositoryInput): Promise<void>;
}
