export const STAFF_SESSION_EXPIRED = "Votre session admin n’est plus active. Reconnectez-vous pour continuer.";

export class StaffBookingError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "StaffBookingError";
  }
}

/** Keep authorization failures distinct from an unavailable slot or an invalid date. */
export async function readStaffBookingResponse<T>(
  response: Response,
  fallback: string,
): Promise<T> {
  if (response.status === 401) throw new StaffBookingError(STAFF_SESSION_EXPIRED, 401);
  let result: { ok?: boolean; message?: unknown };
  try {
    result = await response.json();
  } catch {
    throw new StaffBookingError(fallback, response.status);
  }
  if (!result || typeof result !== "object" || !response.ok || result.ok !== true) {
    throw new StaffBookingError(
      typeof result?.message === "string" ? result.message : fallback, response.status,
    );
  }
  return result as T;
}

export function isStaffSessionExpired(error: unknown): boolean {
  return error instanceof StaffBookingError && error.status === 401;
}
