import type { NextFunction, Request, RequestHandler, Response } from 'express';

type AsyncRouteHandler = (req: Request, res: Response) => Promise<void>;

/** Express 4 no captura rechazos async: los reenvía al errorHandler central. */
export function asyncHandler(fn: AsyncRouteHandler): RequestHandler {
  return (req, res, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}
