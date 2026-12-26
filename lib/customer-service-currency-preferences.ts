import { createRoleJsonArchive, type AcquireRoleArchiveLock } from "@lotus-yunzai/storage";

/** One owner-level preference shared by customer-service consumers; no game price data is stored here. */
export function createCustomerServiceCurrencyPreferences(directory: string, lock: AcquireRoleArchiveLock,
  scopedOwner?: Parameters<typeof createRoleJsonArchive>[2]["scopedOwner"]) {
  const archive = createRoleJsonArchive(directory, lock, { subject: "customer-service-currency", lockSuffix: "currency-preference", maxBytes: 1024, rejectNull: true, scopedOwner });
  function parse(value: unknown): string | undefined {
    if (value === null) return;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("customer-service-currency-invalid");
    const row = value as Record<string, unknown>;
    if (row.version !== 1 || row.currency !== null && (typeof row.currency !== "string" || !/^[A-Z]{3}$/u.test(row.currency))) throw new TypeError("customer-service-currency-invalid");
    return row.currency === null ? undefined : row.currency as string;
  }
  // The storage slot is an owner setting, not a game UID. All consumers use the same slot.
  return {
    async read(owner: string, verify: () => Promise<void>) {
      await verify();
      const result = parse(await archive.read(owner, "1"));
      await verify();
      return result;
    },
    async set(owner: string, currency: string | null, verifyInternationalOwner: () => Promise<void>) {
      if (currency !== null && !/^[A-Z]{3}$/u.test(currency)) throw new TypeError("customer-service-currency-invalid");
      return archive.update({ qq: owner, uid: "1" }, verifyInternationalOwner, current => {
        parse(current);
        return { document: { version: 1, currency }, result: currency ?? undefined };
      });
    },
  };
}
