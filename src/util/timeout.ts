export class TimeoutError extends Error {
  constructor(
    public readonly ms: number,
    public readonly label: string,
  ) {
    super(`timeout after ${ms}ms: ${label}`);
    this.name = "TimeoutError";
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let handle: NodeJS.Timeout | undefined;
  const timer = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new TimeoutError(ms, label)), ms);
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}
