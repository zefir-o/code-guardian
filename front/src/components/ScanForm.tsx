import { useState, type FormEvent } from "react";

interface ScanFormProps {
  submitting: boolean;
  onSubmit: (repositoryUrl: string) => Promise<void>;
}

export function ScanForm({ submitting, onSubmit }: ScanFormProps) {
  const [repositoryUrl, setRepositoryUrl] = useState("");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (repositoryUrl.trim()) void onSubmit(repositoryUrl);
  }

  return (
    <form className="scan-form" onSubmit={handleSubmit}>
      <label htmlFor="repository-url">GitHub repository URL</label>
      <div className="form-row">
        <input
          id="repository-url"
          name="repositoryUrl"
          type="url"
          value={repositoryUrl}
          onChange={(event) => setRepositoryUrl(event.target.value)}
          placeholder="https://github.com/owner/repository"
          aria-describedby="repository-hint"
          autoComplete="url"
          spellCheck={false}
          required
        />
        <button type="submit" disabled={submitting || !repositoryUrl.trim()}>
          {submitting ? "Starting…" : "Start"}
        </button>
      </div>
      <p id="repository-hint" className="hint">
        Use a public repository URL in the form https://github.com/owner/repository.
      </p>
    </form>
  );
}
