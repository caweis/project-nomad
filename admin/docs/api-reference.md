# API reference

Open **Settings → API Reference** to browse the operations available on your appliance. NOMAD serves the reference and its OpenAPI 3.1 document locally, so you can read them without an internet connection. [Browse the reference](/reference) or [open the OpenAPI document](/api/openapi.json).

To check that the appliance is responding, send `GET /api/health`. A healthy server returns `{"status":"ok"}`.

The reference lists the fields for each request. File uploads use multipart form data. Chat can return JSON or stream the reply as server-sent events. Operations that require a local network connection say so in their descriptions. Requests sent from the reference run on this appliance.
