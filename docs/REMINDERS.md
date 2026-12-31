# Review reminders

Recall can send one notification a day, at a time you choose, when cards are due. Your [sync server](SYNC.md) sends it,
so it arrives even when Recall is closed. Each device turns reminders on for itself.

**Status: built, not yet verified on a real iPhone.** The tests cover everything up to the push service's door (see
[ACCEPTANCE.md](ACCEPTANCE.md)). Use **Send a test** below to check the rest.

## Turn them on (iPhone)

You need iOS 16.4 or later, and the sync server updated to this version of Recall (`./deploy.sh` on the server).

1. Open Recall from its Home Screen icon. iPhone allows notifications only for apps on the Home Screen, not for a Safari
   tab.
2. If Recall says a new version is ready, choose **Reload now**.
3. Make sure Settings → Sync between devices says the phone is connected.
4. In Settings → Review reminders, choose a time and **Turn on reminders**, then **Allow** when iPhone asks.
5. Choose **Send a test**. A notification should appear within a few seconds.

If you remove Recall from the Home Screen and add it again, for a new icon say, turn reminders on again afterward.

## When one is sent

- Once a day, at the chosen time in the timezone set in Settings, if at least one card is due. If none is, the server
  keeps looking for three hours and sends one when a card comes due; after that it waits for the next day.
- Changing the time never brings a second reminder on a day that already had one; the new time starts the next day.
- It says how many cards are due now and how many more come due later that day. It never includes card text or topics,
  because a notification can show on a locked screen.
- It also sets the count on Recall's icon. Opening Recall updates the count.
- The server knows only what has synced. If you reviewed while the phone couldn't reach it, the count can be too high.
- The phone doesn't need Tailscale on to receive a reminder. It does to sync, and to change these settings.

## How it travels

The server encrypts each message for the one device and hands it to that browser's push service: Apple for iPhone,
iPad, and Safari; Google, Mozilla, or Microsoft for other browsers. The push service can't read the message. It does
see that one was sent, when, and the server's internet address. The server needs outbound HTTPS to `*.push.apple.com`;
nothing needs to reach the server from the internet.

Push services require a contact address with each request. The default, `mailto:recall@example.com`, identifies nobody. Set
`RECALL_PUSH_CONTACT` to a `mailto:` or `https://` address to use your own.

## Turning them off

**Turn off** in Settings, disconnecting from sync, restoring a backup, and deleting all data each stop this device's
reminders in two ways: the server forgets the device, and the phone ends its subscription. Either is enough, so it also
works while the server is out of reach. If both fail, Recall says so; turn off notifications for Recall in the phone's
own settings.

## If one doesn't arrive

- Send a test. If it fails, Settings shows the reason the push service gave.
- On iPhone, check Settings → Notifications → Recall, and whether a Focus is on.
- Look at the server's log (`docker compose logs recall`): each reminder, test, and failure is one line.
- If Settings says reminders are off, the push service reported that this device's subscription ended. Turn them on again.
