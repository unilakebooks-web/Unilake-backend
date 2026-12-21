/** The database no longer has the row a write was aimed at (Prisma P2025). */
export function isRecordGone(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "P2025";
}
