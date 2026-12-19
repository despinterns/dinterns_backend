# DInterns admin tools

## Before deployment

- Set `ADMIN_FACTOR_KEY` in the backend secret store. Generate it once with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Use the same value on every instance and retain a secure backup. Changing the key makes enrolled authenticator secrets unreadable. If omitted, the backend uses the refresh secret. Set the dedicated key before enrolling any admins.
- In the LinkedIn developer app enable [Share on LinkedIn](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin) and [Sign In with LinkedIn using OpenID Connect](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2). Register the exact frontend callback URL, e.g. `https://dinterns.online/linkedin/callback` or `http://localhost:5173/linkedin/callback` for local testing. Set `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET` on the backend. The callback uses `FRONTEND_URL`.
- Without LinkedIn credentials students can copy a draft and open LinkedIn. Direct publishing creates a public text post after the student confirms and authorizes it. Document PDFs stay private. Check LinkedIn activity before retrying an interrupted publish.

## Admin controls

- At `/admin/security`, each admin can enroll separately. Keep the recovery code offline. A code used for enrollment cannot be reused for sign-in. Wait for the next code.
- At `/admin/maintenance`, pause features individually or pause the site. Keep admin access available to restore service. Pausing the site does not extend deadlines or stop scheduled jobs.
- At `/admin/health`, distinguish live probe results from configuration indicators. Configured credentials alone do not confirm service availability.
- Bulk actions affect selected rows on the current page. Check the results for failed rows before retrying.
