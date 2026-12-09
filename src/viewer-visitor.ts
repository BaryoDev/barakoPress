import type { PressConfig } from "./config.js";
import { deliveryHeaders, singleIp } from "./delivery.js";
import { readEnv, type PressEnv } from "./env.js";
import { visitorIp } from "./routes/share.js";

/*
 * Who is signing in, for the CMS (barakoCMS "A renderer serving many sites").
 *
 * Every sign-in call Press makes leaves this server, so the CMS sees Press's address, Press's user
 * agent and no device id. A call that carries the renderer key and one valid `X-Barako-Visitor-IP` is
 * counted per visitor and checked against the visitor's own device. The user agent and `X-Device-Id`
 * are read by the CMS from the request it gets, so they are forwarded too. None of the three is
 * logged here or anywhere that calls this.
 */

/** The three headers a CMS sign-in call may carry about the visitor, and no others. Empty when the renderer key is not being sent. */
export interface VisitorHeaders {
    "X-Barako-Visitor-IP"?: string;
    "User-Agent"?: string;
    "X-Device-Id"?: string;
}

const LONGEST_USER_AGENT = 512;
const DEVICE_ID = /^[\x21-\x7e]{1,128}$/;

/**
 * The visitor's address, user agent and device id, taken from the request the visitor made.
 *
 * The address comes from `visitorIp`, the same read the share redeem and the social exchange use:
 * the header `sites.visitorIpHeader` names, kept only when it is exactly one IPv4 or IPv6 literal.
 * The device id is the visitor's own `X-Device-Id` and is not made up here: none is sent when the
 * request carries none. All of it goes only when the renderer key goes, the same rule as
 * `deliveryHeaders`, since the CMS ignores it without the key.
 */
export function visitorHeaders(config: PressConfig, request: Request, env: PressEnv = readEnv()): VisitorHeaders {
    if (!(deliveryHeaders(config, env) as Record<string, string>)["X-Barako-Renderer-Key"]) return {};
    const out: VisitorHeaders = {};
    const address = singleIp(visitorIp(config, request));
    if (address) out["X-Barako-Visitor-IP"] = address;
    // eslint-disable-next-line no-control-regex
    const agent = (request.headers.get("user-agent") ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, LONGEST_USER_AGENT);
    if (agent) out["User-Agent"] = agent;
    const device = request.headers.get("x-device-id")?.trim();
    if (device && DEVICE_ID.test(device)) out["X-Device-Id"] = device;
    return out;
}
