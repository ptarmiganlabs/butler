# TLS settings for email

Butler 17.0.0 uses all TLS settings for its mail server. Earlier versions read `serverName`, `ignoreTLS` and `requireTLS` from the config file, but the settings had no effect.

Check these settings before you upgrade. For some configurations, emails stop or are sent differently.

## Before you upgrade

| Your config file                                           | What changes in 17.0.0                                           | What to do                                                                                                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secure: false` and `requireTLS: true`                     | Butler sends emails only if the connection can switch to TLS.    | If the mail server supports TLS, nothing. If it doesn't, turn on TLS in the mail server. Set `requireTLS: false` only if you accept that emails and the login are sent unencrypted. |
| `secure: false`, `ignoreTLS: true` and `requireTLS: false` | Butler doesn't switch to TLS, even if the mail server offers it. | Set `ignoreTLS: false`, unless you want emails to be sent unencrypted.                                                                                                              |
| `serverName` has a value                                   | Butler uses that name for TLS instead of `host`.                 | Check that the name is in the mail server's certificate, or leave the setting empty to use `host`.                                                                                  |

`requireTLS: true` is the value in Butler's config file template, so many config files have it.

## Settings

The settings are in `Butler.emailNotification.smtp`:

```yaml
Butler:
    emailNotification:
        smtp:
            host: my.emailhost.net
            port: 587
            secure: false
            tls:
                serverName:
                ignoreTLS: false
                requireTLS: true
                rejectUnauthorized: true
```

| Setting                  | Description                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `secure`                 | `true`: the connection is encrypted from the start, usually on port 465. `false`: the connection starts unencrypted and then switches to TLS if possible, usually on port 25 or 587. |
| `tls.serverName`         | Name to use for TLS, and to look for in the mail server's certificate. If empty, Butler uses `host`. Useful when `host` is an IP address.                                            |
| `tls.ignoreTLS`          | Used when `secure` is `false`. `true`: don't switch to TLS, even if the mail server offers it.                                                                                       |
| `tls.requireTLS`         | Used when `secure` is `false`. `true`: send emails only if the connection can switch to TLS. Wins over `ignoreTLS`.                                                                  |
| `tls.rejectUnauthorized` | `true`: don't send emails if the mail server's certificate can't be verified.                                                                                                        |

## Test the settings

Start Butler with the `--test-email-address` option to send a test email:

```bash
butler --configfile config.yaml --test-email-address admin@example.com
```

## Troubleshooting

If `requireTLS` is `true` and the mail server can't switch to TLS, Butler sends no emails and logs an error with this text:

```text
Error upgrading connection with STARTTLS
```

The mail server's own answer follows on the same line.
