export class HttpError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, code = 'bad_request') => new HttpError(400, code, msg);
export const unauthorized = (msg = 'Unauthorized', code = 'unauthorized') => new HttpError(401, code, msg);
export const forbidden = (msg = 'Forbidden') => new HttpError(403, 'forbidden', msg);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);
export const conflict = (msg: string, code = 'conflict') => new HttpError(409, code, msg);
export const unprocessable = (msg: string, code = 'unprocessable') => new HttpError(422, code, msg);
export const tooMany = (msg: string, code = 'rate_limited') => new HttpError(429, code, msg);
export const upstream = (msg: string, code = 'upstream_error') => new HttpError(502, code, msg);
