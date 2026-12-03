**Settings → Accounts** (admins only) manages who can use wapa-box without opening Jellyfin's dashboard. The accounts are Jellyfin's, so the same name and password work in every app and browser:

- **Add** an account, **reset** a password, or **remove** an account (its watch history goes with it).
- **Switch off** an account to stop it signing in for a while.
- **Make admin** or remove admin. The last admin can't be removed, switched off, or demoted, and you can't change your own rights.
- **Libraries:** all of them, or only the ones you tick.
- **Downloads:** none, watch only, or add and manage, per account, plus a default for accounts with no setting of their own.

Admins are the only ones who see the System page (server status, updates, restart) and the Accounts page. Requests have their own permissions in Jellyseerr.

The download levels are enforced on the server, not in the page. They live in `/var/lib/wapa-box/permissions.json`. For each request, nginx asks `/usr/lib/wapa-box/access` (started by `wapa-box-access.socket` as a throwaway user with no rights), which asks Jellyfin whose sign-in the request carries and looks that account up. Only admins can change the file, through the same trigger the System page uses, and only to one of the three levels.

