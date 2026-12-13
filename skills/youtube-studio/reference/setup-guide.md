# Setting up the YouTube sign-in

## 1. Google Cloud project
1. Open https://console.cloud.google.com/ and create a project, for example `youtube-studio-mcp`.
2. APIs & Services › Library: enable **YouTube Data API v3**, **YouTube Analytics API** and **YouTube Reporting API**.

## 2. OAuth consent (Google Auth Platform)
1. **Branding:** app name, support email, developer contact email.
2. **Audience:** user type *External*. While the status is *Testing*, add the Google account that owns the channel under **Test users**.
3. **Data Access:** add scopes:
   - `https://www.googleapis.com/auth/youtube.readonly`
   - `https://www.googleapis.com/auth/yt-analytics.readonly`
   - `https://www.googleapis.com/auth/yt-analytics-monetary.readonly` (revenue)
   - `https://www.googleapis.com/auth/youtube.force-ssl` (caption downloads, later write tools)
   - `https://www.googleapis.com/auth/youtube.upload` (later upload tool)

## 3. OAuth client
**Clients › Create client › Desktop app.** Download the JSON. A Desktop client accepts any `http://127.0.0.1:<port>` redirect, which `login` uses.

## 4. Import and sign in (the user runs these)
```sh
! <CLI> import-client ~/Downloads/client_secret_….json --move
! <CLI> login                 # read-only analytics and content
! <CLI> login --monetary      # plus revenue
! <CLI> login --write         # plus caption downloads and future write tools
```
On Google's screens, pick the account. If the channel belongs to a brand account, pick the brand account on the "Choose an account or brand account" step.

## The 7-day limit
While the app is in *Testing*, Google expires refresh tokens after 7 days, so `login` has to be repeated weekly. Publishing the app (Audience › Publish app) removes the limit. An unverified app in production shows a "Google hasn't verified this app" warning during sign-in and is limited in how many users can sign in, which is fine for personal use. Check Google's current rules on the Audience page before publishing.

## Removing access
`! <CLI> logout` revokes the token with Google and deletes it. You can also remove the app at https://myaccount.google.com/permissions.
