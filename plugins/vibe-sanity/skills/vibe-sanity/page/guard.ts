/**
 * Which requests the local `serve` server answers.
 *
 * The server listens on 127.0.0.1, but any website the person has open can
 * still send requests to it if it guesses the port: a form or fetch to
 * http://127.0.0.1:<port>/finish, or a DNS name rebound to 127.0.0.1. So:
 *
 * - The Host header must be 127.0.0.1:<port> or localhost:<port>. A rebound
 *   name arrives with its own Host, and is refused.
 * - Anything other than GET must carry an Origin equal to http://<Host>.
 *   Browsers send Origin on every POST and PUT, same-origin ones included, so
 *   the page itself passes and another site cannot.
 * - A GET that does carry an Origin must carry the same one.
 */
export interface RequestInfo {
  method: string;
  host: string | undefined;
  origin?: string | undefined;
  port: number;
}

export function requestAllowed({ method, host, origin, port }: RequestInfo): boolean {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!host || !allowedHosts.includes(host.toLowerCase())) return false;
  const ownOrigin = `http://${host.toLowerCase()}`;
  if (origin !== undefined) return origin.toLowerCase() === ownOrigin;
  return method === "GET" || method === "HEAD";
}
