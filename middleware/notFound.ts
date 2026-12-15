import type { RequestHandler } from 'express';

import { HttpError } from '../lib/http.ts';

export const notFound: RequestHandler = (req, res, next) => {
  next(new HttpError(404, `Not Found - ${req.originalUrl}`));
};
