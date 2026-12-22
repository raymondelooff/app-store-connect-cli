# app-store-connect-cli

The App Store Connect API from the command line: one command for every operation,
generated from [Apple's OpenAPI specification](https://developer.apple.com/app-store-connect/api/)
with [Cloudflare Forge](https://github.com/cloudflare/forge). One file, no dependencies,
JSON output.

This project is not affiliated with Apple.

## Install

Needs Node 24 or newer.

```sh
npm install --global @raymondelooff/app-store-connect-cli
```

## Credentials

Create an API key in App Store Connect under Users and Access > Integrations. The CLI
reads it from the environment only, and signs a token that lasts ten minutes:

| Variable | Value |
| --- | --- |
| `APP_STORE_CONNECT_ISSUER_ID` | Issuer ID |
| `APP_STORE_CONNECT_KEY_ID` | Key ID |
| `APP_STORE_CONNECT_PRIVATE_KEY` | Contents of the `AuthKey_<key id>.p8` file |

## Usage

```sh
app-store-connect apps list --fields-apps name,bundleId
app-store-connect builds list --filter-app 123456789 --sort=-uploadedDate --limit 5
app-store-connect app-store-versions create --app 123456789 --platform IOS --version-string 1.2.0
app-store-connect app-store-version-localizations update <id> --whats-new "Bug fixes"
app-store-connect beta-groups add-beta-testers <group id> --id <tester id>
```

`--help` works on its own, on a group and on a command. Flags follow the API:

- `filter[app]` is `--filter-app`, and `fields[apps]` is `--fields-apps`. Separate values
  with commas. Write a value that starts with a dash as `--sort=-uploadedDate`.
- Attributes and relationships of a request body are flags; a relationship takes an id. Set
  a boolean to false with `--no-<flag>`. `--json` takes a whole body, for example to set an
  attribute to `null`.
- `--all` follows every page of a list.
- `--dry-run` prints the request without sending it, and needs no credentials.

Sales and finance reports are printed as text. The exit code is 1 when a request fails and
2 when the command line or the credentials are wrong.

### Uploading files

Creating a screenshot, preview or other asset reserves an upload. Pipe it to `upload`,
which sends the file and prints the id and checksum to confirm it with. Leave the checksum
out for assets whose `update --help` does not list it:

```sh
app-store-connect app-screenshots create --app-screenshot-set <id> --file-name home.png --file-size "$(wc -c < home.png)" \
  | app-store-connect upload home.png
app-store-connect app-screenshots update <id> --uploaded --source-file-checksum <checksum>
```

## Development

```sh
npm install
npm run build
npm test
```

`npm run build` generates the API client (`src/api/`) and the command table
(`src/cli/commands.json`), and bundles them with the hand-written code in `src/` into
`dist/`. Generated files are not committed.

Update `openapi/openapi.json` to Apple's latest version with `npm run refresh-spec`. Never
edit it by hand: `scripts/openapi.mjs` makes the changes Forge needs when generating.

To release, run the Release workflow. It publishes to npm through
[trusted publishing](https://docs.npmjs.com/trusted-publishers), from the GitHub
environment `release`.

## License

MIT. The specification in `openapi/` is Apple's.
