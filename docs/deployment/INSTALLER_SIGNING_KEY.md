# The installer signing key

One minisign keypair signs what a user downloads from Appstrate: the checksums of the CLI binaries (`release.yml`), the installers
and the channel manifest `channels/latest.json` (`publish-installer.yml`). Current fingerprint: `1EF2FF084226C4FA`. How a user checks
a signature is in [`examples/self-hosting/README.md`](../../examples/self-hosting/README.md#verify-the-installer).

Rotate it when the private key may have leaked.

## Where the key lives

| Half    | Where                                                                                                                                                                                                                  |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Private | The repository secrets `MINISIGN_SECRET_KEY` and `MINISIGN_PASSWORD`, and an offline backup                                                                                                                            |
| Public  | `scripts/appstrate.pub`, and written out in `scripts/bootstrap.sh`, `scripts/bootstrap-runner.sh`, `apps/cli/src/lib/self-update.ts` and the self-hosting README. `scripts/verify.sh` receives it when it is published |

## Rotate

1. Generate the pair on a trusted machine, offline, with a strong passphrase, and back up `appstrate.key`:

   ```bash
   minisign -G -p appstrate.pub -s appstrate.key
   ```

2. Open one pull request that replaces the public key everywhere it is written. This finds every copy:

   ```bash
   git grep -n "$(sed -n 2p scripts/appstrate.pub)"
   ```

3. Merge it and replace the two secrets before the next release tag, with no release in between: `publish-installer.yml` checks what
   it signed against `scripts/appstrate.pub` and refuses to publish on a mismatch.
4. Tag a release, and announce the rotation in its notes.

**An installed CLI does not follow a rotation.** Its public key is compiled in, so `appstrate self-update` refuses everything the new
key signs. The release notes must tell users to install the CLI again with `curl -fsSL https://get.appstrate.dev | bash`. The files of
earlier versions (`https://get.appstrate.dev/v<version>/install.sh`) keep the signature of the old key.
