# Storefront assets

The static files in `storefront/` are public presentation assets, not customer uploads. Their names are the complete lowercase SHA-256 digest of the bytes plus the file extension. They are tracked alongside `../newspaper-archive.html` and must ship in the same release. The asset directory is binary in Git to keep these hashes identical on Windows and Linux.

The checked-in WebP/PNG images, WOFF2/TTF fonts, PDF engine, and Three.js reader are the original bytes extracted from the storefront template. Keep their existing license notices. For new source artwork, save the final delivery bytes under their SHA-256 name and update the template URL. Do not populate this directory from API data, saved orders, account information or uploads.

The shared glass UI has an editable source: run `node build-storefront-glass.mjs` from `app/account` with its dependencies installed. This writes the current hashed JavaScript file with its license and updates the existing template slot. Do not rewrite an old immutable file; remove superseded bundles only when they are no longer referenced by a released version.
