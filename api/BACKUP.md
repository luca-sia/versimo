# API backup and restore

What the API at `versimo.dev/api` holds, where the copy is, and how to bring it back. The restore steps are written from the backup recipes and have **not been run for Versimo**. Treat the first run as a rehearsal, on a scratch database, before you need it.

The boxes and units named here belong to the `luca-sia/lucaversia` and `luca-sia/lucasia-infra` repos. Change them there, and this file with them.

## What is held

| Data | Where it lives | Copy | State |
| --- | --- | --- | --- |
| Database `versimo`: users, projects, modules, history, sealed keys | Postgres 18 on the UK box, port 5432, reached through Hyperdrive `5fc4a1d2d6d54e879b7d8db0c4900f76` | pgBackRest stanza `main`, which copies the whole cluster to the second UK box, encrypted | Covered |
| Update bundles and assets, `updates/<projectId>/` | R2 bucket `versimo-updates` (default jurisdiction) | Nightly R2 copy in `lucasia-infra` (`backup/cloudflare.env`, `R2_BUCKETS`) | **Not copied yet**: the bucket is not in that list |
| History older than the plan window | NAS archive, see [README](README.md#archive-on-devices) | None other: the NAS archive is the only copy of a moved row | A database restore does not bring these rows back |
| Worker code | This repo | git | Covered |
| Worker secrets | Cloudflare, write only | See [Secrets](#secrets) | Not all recorded |

Database backups, from `lucaversia` `docs/runbooks/pgbackrest.md`:

- A full backup on Sunday and a differential on the other days, at 02:30 UTC. WAL is archived at most 60 seconds behind, so a point in time can be chosen. If archiving fails for long enough, pgBackRest drops WAL and leaves a gap until the next full backup.
- 14 days are kept.
- `pgbackrest-check.service` runs hourly. `pgbackrest-restore-test.service` restores the cluster to a scratch directory on Sunday and Wednesday. It proves the cluster comes back, but it does not count rows in `versimo`.

The cluster also holds other databases, including a UK only client's. Restore on a UK box only, and never copy the cluster or its backups off them.

## Restore the database

For a lost or damaged `versimo` database while the box is up. It does not touch the running database until the swap. If the box itself is lost, follow "Restore the whole cluster" in `pgbackrest.md` instead.

1. Read what backups exist: `sudo -u postgres pgbackrest --stanza=main info`.
2. Stop releases: set the repository variable `VERSIMO_AUTO_DEPLOY` to `off`.
3. If the current database can still be read, keep what must be done again after the restore: `sudo -u postgres psql -d versimo -c 'copy erased_projects to stdout'`, and its database grants from `sudo -u postgres psql -c '\l+ versimo'`.
4. Take the database out of the latest backup. This restores the cluster to a private scratch directory, dumps `versimo` and removes the scratch copy. It goes back to ten minutes ago, so after damage older than that use step 4a.

       sudo systemctl start pgbackrest-extract@versimo.service
       sudo cat /var/lib/pgbackrest/status/restore-test.json      # pass, and exportPath

   4a. For an earlier time, follow "Restore to a time" in `pgbackrest.md` on a separate UK recovery host, then `pg_dump -Fc versimo` from it.

5. Load it beside the live database and check it:

       sudo -u postgres createdb -O versimo_app versimo_restore
       sudo -u postgres pg_restore --exit-on-error -d versimo_restore /EXACT/exportPath
       sudo -u postgres psql -d versimo_restore -c 'select count(*) from projects' -c 'select count(*) from modules' -c 'select max(name) from versimo_migrations'

6. Swap, only with the owner's yes. Writes made after the restore point are lost. The name stays `versimo`, so Hyperdrive and `pg_hba.conf` need no change.

       sudo -u postgres psql -c 'alter database versimo allow_connections false' \
         -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'versimo'" \
         -c 'alter database versimo rename to versimo_before_restore' \
         -c 'alter database versimo_restore rename to versimo'

   Grant again any database rights step 3 listed. A new database has none of them.
7. Delete again what had been deleted since the restore point. Projects: each id from step 3 that the restored `projects` table holds, leaving out any that the damage itself deleted. Accounts: Versimo keeps no list of erased people, so ask Lucasia ID which accounts were deleted in that time and delete those from `users`; their projects go with them.
8. Run migrations newer than the backup: `npm run migrate -- --dry-run`, then `npm run migrate`.
9. Check `https://versimo.dev/api/health` answers 200 with `db` and `read` ok, and that `npx versimo list` shows the live version of `api`. Set `VERSIMO_AUTO_DEPLOY` back to `on`.
10. Remove the dump, which is plaintext data. Remove `versimo_before_restore` only once the owner accepts the restore.

## Restore the update bundles

Until the bucket is in `R2_BUCKETS` there is no copy to restore: publish the bundles again from each app's own build. Once it is, from a machine with the `uk2` SSH alias:

    rclone copy uk2:/srv/backups/cloudflare/r2/versimo-updates <remote>:versimo-updates

The copy never deletes, so it can hold objects of projects that have since been erased. Remove `updates/<projectId>/` for every erased project after the restore.

## Secrets

Cloudflare does not show a secret again, and no backup job copies them. A secret without a saved copy has to be made again.

| Secret | If it is lost |
| --- | --- |
| `SESSION_SECRET` | Sign in sessions end, and customer keys sealed as `v1` can no longer be read: each owner enters theirs again. Keep a copy in the secret store. |
| `CLIENT_SECRET` | Saved in 1Password `LUCASIA/versimo-production`. Or issue a new one on Lucasia ID. |
| `UPDATES_SIGNING_KEY` | Kept in 1Password `LUCASIA/versimo-production` (`updates-signing-key`). A new key needs a new certificate in every app build. |
| `GITHUB_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | Make new ones in the GitHub app settings. |
| `OPENROUTER_API_KEY`, `LUCAVERSIA_ISSUE_REPORTS_TOKEN`, `LUCAVERSIA_ACCESS_CLIENT_ID`, `LUCAVERSIA_ACCESS_CLIENT_SECRET` | Issue new ones. |
| `POSTHOG_PROJECT_KEY`, `CF_PURGE_TOKEN` | Read the project key in PostHog again, or issue a new Cloudflare token. |

With the KMS on, `v2` values also need the OVHcloud service key: deleting it makes them unreadable, whatever is restored.
