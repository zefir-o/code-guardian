export type RepositoryUrlValidation = { repositoryUrl: string } | { error: string };

export function validateGithubRepositoryUrl(value: string): RepositoryUrlValidation {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return { error: "repositoryUrl must use https" };
    if (url.hostname !== "github.com") return { error: "repositoryUrl host must be github.com" };
    if (url.username || url.password) return { error: "repositoryUrl must not contain credentials" };
    if (url.search || url.hash) return { error: "repositoryUrl must not contain a query or fragment" };
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== 2 || segments.some((segment) => segment === "." || segment === "..")) {
      return { error: "repositoryUrl must have the form https://github.com/<owner>/<repo>" };
    }
    return { repositoryUrl: url.toString() };
  } catch {
    return { error: "repositoryUrl must be a valid URL" };
  }
}
