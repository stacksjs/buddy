/** A team or project in an issue tracker whose issues a Harness project shows. */
export interface IssueProjectBinding {
  /** The account it is read through. The host keeps that account's key. */
  account: string
  /** A Linear team key or a Jira project key. */
  project: string
}

/** The bindings a project may hold, without duplicates. Null when one is malformed. */
export function acceptedIssueProjects(value: unknown): IssueProjectBinding[] | null {
  if (!Array.isArray(value) || value.length > 50) return null
  const bindings = new Map<string, IssueProjectBinding>()
  for (const item of value as Partial<IssueProjectBinding>[]) {
    if (typeof item?.account !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(item.account)
      || typeof item.project !== 'string' || !/^[A-Z][A-Z\d_]{0,49}$/u.test(item.project)) return null
    bindings.set(item.account + ' ' + item.project, { account: item.account, project: item.project })
  }
  return [...bindings.values()]
}
