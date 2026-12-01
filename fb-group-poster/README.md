# Groupbook

Groupbook is a local app for saving Facebook group ads with photos, a description, and a price. It builds a posting queue and prepares drafts in Chrome.

## Clone and start Groupbook

1. Install Git, Node.js 20 or newer, and Google Chrome.
2. In PowerShell, go to the folder where you want to keep the project. Replace `YOUR-REPOSITORY-URL` with the clone URL from your repository hosting page:

   ```powershell
   git clone YOUR-REPOSITORY-URL groupbook
   Set-Location groupbook
   ```

3. Install the project's dependencies:

   ```powershell
   npm.cmd ci
   ```

4. Start the local server and leave the PowerShell window open:

   ```powershell
   npm.cmd start
   ```

5. Open [Groupbook](http://127.0.0.1:3000/) in your usual browser. Click **Open Chrome workspace** beside **Scan groups** and leave the workspace window open.
6. Click **Scan groups**. If Facebook asks you to sign in, sign in in that workspace. Groupbook will continue the scan and save the links in **Facebook group links**. You can also paste direct group links into that field.
7. Save a post, select it, and click **Create queue for saved post**. Follow the steps below to prepare and submit your drafts.

To stop Groupbook, press **Ctrl+C** in the PowerShell window. For later sessions, run `npm.cmd start` from the project folder again.

## Prepare a batch

1. Save a post with up to eight PNG, JPEG or WebP photos, at most 5 MB each and 20 MB in total. The currency defaults to AED and can be changed.
2. Click **Scan groups** to open a Facebook tab in the existing Chrome workspace. Groupbook scrolls the joined-groups list and saves the links into **Facebook group links**. Use **Refresh** to reset every group in the current posting queue to Pending.
3. Select a post in **Saved posts** to make it active. Its check mark and selection are saved. **Post ads** uses that post’s caption and photos for each group until you select another post. Keep the Chrome workspace open so each draft opens in a new tab.
4. Review the draft and click Post in Facebook. Return to Groupbook and select **Mark as submitted** or **Skip group**. Repeat for the next group.
   You can also review open drafts and click **Auto post** to click Post in each open Facebook group composer in the Chrome workspace. Groupbook marks matching queued ads as submitted. Groups may still require moderator approval.
5. Groupbook automatically checks your posts awaiting approval in the current group. **Safe** means Facebook reported zero pending posts. **Not safe** means there are pending posts or Groupbook could not yet confirm zero. If the composer varies by group, use **Open group** to finish the draft in Facebook.

Posts, photos, saved links, the active post selection, and the queue are stored in the local JSON database at data/workspace.json. They survive browser-data clearing and server restarts. To migrate older posts, open the updated app using the same browser profile and address where you saved them. Facebook keeps any group moderation and approval steps.

## Optional group scan

The original **Scan groups** dashboard is still available at `/groups`. It uses the Meta app set in `FACEBOOK_APP_ID` and optionally `FACEBOOK_GRAPH_VERSION`. Access depends on permissions available to that Meta app. A successful scan saves the list to `data/groups.json`. You can also paste group links directly in the post workspace.

## Checks

Run `npm test` for the local API tests.
