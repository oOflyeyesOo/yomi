# Yomi: one service, two entry points

The README and `/` should help a first-time visitor make a working API request
or connect Stremio. A Stremio-first design buries API discovery; a developer
console hides the addon. The selected design gives both paths equal weight.

Use a shared Yomi wordmark and original artwork. Lead the README with Docker,
then show real requests, studio discovery, catalog and ID support, first-run
downloads, optional integrations and limitations. Keep credits and license.
The mobile-friendly homepage offers an example request and a copyable manifest
URL for the current instance. Report service health separately from dataset
availability. The addon provides catalogs and metadata, not playback.

Prioritize search continuity, reliable anime details and correct Stremio years.
Keep the existing single Node/SQLite service and public response shapes.
Use Node 24 for verification. No additional runtime services or UI dependencies.
