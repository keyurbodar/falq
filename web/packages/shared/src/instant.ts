/** What a decoded timestamp (`DateTime.Utc`) says about when it is. */
export interface Instant {
  readonly epochMilliseconds: number;
}

export const instantIso = (instant: Instant): string =>
  new Date(instant.epochMilliseconds).toISOString();
