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

Create an API key in App Store Connect under Users and Access > Integrations, download
its `AuthKey_<key id>.p8` file and log in:

```sh
app-store-connect auth login
```

This asks for the file, the key ID and the issuer ID, checks the key with Apple and stores
it in the keyring of the system: the Keychain on macOS, the keyring that `secret-tool` uses
on Linux (package `libsecret-tools` on Debian and Ubuntu, `libsecret` elsewhere), and the
Credential Manager on Windows. `auth status` shows and checks the key in use, and
`auth logout` deletes the stored one.

Windows needs [`@napi-rs/keyring`](https://www.npmjs.com/package/@napi-rs/keyring) for that.
`auth login --use-keyring` installs it with npm in `~/.config/app-store-connect/native`.

Without a working keyring the key is stored unencrypted in
`~/.config/app-store-connect/credentials.json` (or under `$XDG_CONFIG_HOME`), with a
warning. On macOS and Linux only you can read that file. `auth login --use-keyring` fails
instead, and `--no-use-keyring` always uses the file and deletes the key in the keyring.

In CI, or to keep the key in a secret store, set it in the environment. When any of these
variables is set, the stored key is not used:

| Variable | Value |
| --- | --- |
| `APP_STORE_CONNECT_ISSUER_ID` | Issuer ID |
| `APP_STORE_CONNECT_KEY_ID` | Key ID |
| `APP_STORE_CONNECT_PRIVATE_KEY` | Contents of the `AuthKey_<key id>.p8` file |

The key signs access tokens that last ten minutes. A token is stored with the key and used
for every request until it is about to expire. With a key from the environment, a token is
kept in memory and lasts for one command.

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

The Refresh spec workflow checks for a new version daily and opens a pull request with it.

## License

MIT. The specification in `openapi/` is Apple's.
