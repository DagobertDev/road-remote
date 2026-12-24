# Road Remote

Big playback buttons for Spotify, meant for a phone in a car mount. It is a static page with no server and no build step. For personal use, and not affiliated with Spotify.

## Setup

1. On GitHub's free plan, Pages needs a public repository: **Settings > General > Danger Zone > Change visibility**. Then open **Settings > Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`.
2. Open the published page on your phone. It shows the exact Redirect URI you need.
3. In the [Spotify developer dashboard](https://developer.spotify.com/dashboard), create an app with **Web API** ticked and that Redirect URI. This needs Spotify Premium.
4. Paste the app's Client ID into the page, tap **Connect Spotify** and pick up to four playlists.
5. In Chrome's menu, choose **Add to Home screen**.

## Good to know

- Search shows songs, artists, albums and playlists in one list, with matches from your own playlists near the top. A tapped song is followed by the rest of its album. Playlists made by Spotify may be missing, because Spotify limits them for apps like this.
- Every tap needs mobile data.
- If nothing is active, it looks for Spotify on your phone. If it can't find it, open Spotify once.
- The Client ID, sign-in and chosen playlists are stored only in your browser. Never put a Client Secret in this repository; the app doesn't use one.
- Spotify ends the sign-in after about six months. Tap **Connect Spotify** again when asked.
- Set it up, edit playlists and type searches while parked.
