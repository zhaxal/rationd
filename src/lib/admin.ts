export function getAdminEmails(): string[] {
  // Fail closed: unset/empty ADMIN_EMAILS means nobody is an admin.
  const raw = process.env.ADMIN_EMAILS?.trim();
  if (!raw) return [];
  const list = raw
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(list));
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (typeof email !== "string" || !email.trim()) return false;
  const normalized = email.trim().toLowerCase();
  return getAdminEmails().includes(normalized);
}
