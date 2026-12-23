# Proposal

## Why

After the lazy MCP replacement, three gaps remained: legacy SSE upstreams were rejected,
non-loopback pre-registered OAuth redirect URIs were rejected (blocking QuickBooks adoption), and
server-initiated elicitation requests were not relayed to clients.

## What Changes

- Support legacy HTTP event-stream (`transport: "sse"`) upstreams whose endpoint shares the
  configured origin.
- Permit an `https://` `oauth.redirect_uri` when a pre-registered `oauth.client_id` is set; the
  login flow asks the operator to paste the redirect URL (matching origin, path, and `state`).
- Relay `elicitation/create` requests from stdio and legacy SSE upstreams to the calling client
  when it advertised an `elicitation` capability; otherwise reply with JSON-RPC `-32601`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `remote-oauth`: pre-registered non-loopback redirect URI validation and manual callback paste.
- `transport-proxy`: legacy SSE upstream transport and server elicitation request relay.
