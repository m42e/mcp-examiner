# Workbench guide

After a profile is connected, MCP Examiner keeps the server identity and its discovered primitives in a single workspace. The header shows connection state, negotiated protocol revision, endpoint or command, protocol selection, and the connect/disconnect action. The tabs below it are scoped to the selected server.

## Import a configuration

The import editor accepts JSON and can normalize several common MCP client formats. Use **Format** when auto-detection is not enough, then select **Preview** to inspect the profiles and diagnostics before committing them.

![Import servers dialog](assets/import-dialog.png)

Imported profiles are normalized into the app's internal format. Saving from the server rail writes changed servers back to the files they came from. The active path is shown in the title bar and recent configuration paths are available from the title bar menu.

## Add or edit a profile

The structured editor supports these transport choices:

| Transport | Configuration |
| --- | --- |
| Standard I/O | Command, one argument per line, working directory, environment file, and environment entries. |
| Streamable HTTP | URL, headers, optional OAuth settings. |
| HTTP + SSE | Same as Streamable HTTP. For servers that only support MCP 2024-11-05; their URLs often end in `/sse`. |
| Auto-detect | Same as Streamable HTTP. HTTP + SSE is tried when the server rejects Streamable HTTP with status 400, 404, or 405. The Overview tab shows which one is in use. |

With HTTP + SSE, all answers arrive in the event stream. The Network tab shows them in the first `GET` request, not next to the `POST` that they belong to.

WebSocket servers can be imported, edited, and saved, but not connected yet.

All profiles also have a protocol mode. **Auto negotiate** is the default; the dropdown can pin one of the revisions reported by `mcp-examiner versions`.

**Remove MCP server** in the header takes a disconnected server out of the workspace. Its entry is deleted from the configuration file with the next save, everything else in the file is kept.

Secret environment or header values can be marked for managed storage. The value is written to the OS keychain and the profile keeps only a reference. See [OAuth and secret handling](oauth.md) for the storage and redaction rules.

## Overview

Overview separates three useful facts:

- **Server identity**: implementation name, reported version, and negotiated MCP revision after connection.
- **Connection profile**: normalized transport and endpoint or command.
- **OAuth discovery**: metadata source, authorization server, registration options, and advertised scopes when an OAuth flow was observed.

The activity section shows the latest retained semantic protocol events. The full event payloads remain available in the Protocol tab.

## Tools

Tools are listed on the left and can be filtered or sorted. Selecting a tool shows its description, generated argument form, and input schema. Optional arguments are only sent when you set them, and **Clear** leaves them out again. The form handles common JSON Schema fields and can be switched to raw JSON when a server uses a schema that needs manual editing.

Tools, resources, and prompts keep what you entered while the app is running, also when you switch to another tab or server, or connect again. **Reset** restores the initial arguments. Results are kept until the next connection.

![Tool workbench](assets/tool-workbench.png)

Choose **Run tool** to send a manual call. Returned data is rendered with formatted and JSON views where appropriate. Calls update the retained protocol history and can be used as the basis for generated test calls in the Tests tab.

## Resources and prompts

Resources and resource templates use the same two-pane pattern. Select a resource, edit its URI when needed, and choose **Read resource**. Resource results are rendered as structured data or as an MCP Apps preview when the response advertises an embedded UI resource.

Prompts expose the server's prompt arguments as a form. Choose **Get prompt** to inspect the returned messages and rendered content.

## Network and Protocol

The **Network** tab is for Streamable HTTP observations. Each observation can be expanded to inspect redacted request and response headers, bodies, response kind, session id, and errors.

![Network observations](assets/network-observations.png)

The **Protocol** tab is transport-independent. It lists ordered semantic lifecycle, request, response, and internal events with elapsed time and redacted payloads. It is the best place to understand an MCP exchange without reading raw process logs.

The **Console** tab shows what a local server prints to standard error, how its process ended, and the current connection error. It updates while the server is running, keeps the last 2000 lines, and stays available after the connection failed or ended. Known secrets are redacted. A failed connection can be retried after correcting the profile, resolving an input, or completing OAuth.

Errors name what went wrong, followed by a suggestion and the technical details, such as the response body or the last output of the process. The **Network** tab lists the HTTP status, the time until the response, and the body of unexpected responses.

## Timeouts and cancelling

The **Timeout** of a server limits the connection handshake, each discovery list, and each tool, resource, or prompt request. Progress notifications from the server restart the limit. Without a configured timeout, connecting is limited to 60 seconds and a request to 5 minutes.

**Cancel** is available while a server is connecting, while a request is running, and during a test run. The server is sent `notifications/cancelled` for a request. Calls that a cancelled test run did not reach are reported as errors.

A server that hangs does not affect other servers, and it can always be disconnected.

## Save configuration

Use the server rail save button to write changed servers back to the configuration files they were loaded from. New servers go to the most recently opened file. Only those entries change: unchanged servers, fields the app does not know, `inputs`, and everything else in files such as `~/.claude.json` or VS Code's `mcp.json` are kept. A file that is no longer valid JSON is not overwritten.

**Save as** writes all servers in the workspace, and the inputs they refer to, to the chosen JSON file. If that file already exists, servers with the same name are replaced and the rest of the file is kept.

A server profile is marked dirty when it is added, edited, or its protocol selection changes; saving clears the dirty state.

The app does not write resolved secret values into configuration files. Imported credential-bearing values are normalized and redacted where they leave the secure runtime boundary.