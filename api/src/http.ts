export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

/**
 * The quoted ETags in an If-None-Match header, weak markers dropped, or ['*'] when the whole header is `*`.
 * A comma or `*` inside a quoted tag stays part of that tag.
 */
export const sentEtags = (request: Request): string[] => {
  const header = (request.headers.get('if-none-match') ?? '').trim();
  if (header === '*') return ['*'];
  return [...header.matchAll(/(?:W\/)?("[^"]*")/g)].map((m) => m[1]!);
};
