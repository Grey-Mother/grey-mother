# The GitHub App's files

This is the folder `DOCKER_FILES_DIR` in `.env` points to. Forge and the agents both read the key of
your GitHub App from here, so it is on this machine once.

| You work on | Folder |
|---|---|
| One organization | `github-app/` |
| Several organizations | One `github-app-<org>/` for each, with the organization's name in lower case, such as `github-app-acme/` |

Each folder holds:

| File | Content | |
|---|---|---|
| `app-id` | The App's ID, a number | Required |
| `private-key.pem` | A private key of the App | Required |
| `org` | The organization's name, as GitHub spells it | Required |
| `webhook-secret` | The App's webhook secret | Only if you use the webhook |

The files must belong to user 1000, which is who Forge, the controller and the agents run as, and
nobody else should read them:

```bash
chmod 600 files/github-app*/*
chmod 700 files/github-app*
sudo chown -R 1000:1000 files/github-app*
```

The controller reads more from this folder when it is there, such as documents about your
organization for the agents: see "Files" in its
[README](https://github.com/Grey-Mother/forge-controller#what-the-homelab-bundle-must-provide).
