'use strict';
// Regression test for a reported bug: "in god as player mode (host mode),
// we should still be able to adjust the number of minutes for actions and
// talking during day."
//
// #auto-deadline-fields (the act-deadline/vote-deadline minute steppers)
// used to be shown/hidden purely on a since-removed "No God Mode" flag —
// but God Mode drives itself off these exact same two numbers
// (state.actDeadlineMinutes/voteDeadlineMinutes), via the same
// autoPacingOn() engine (see armActDeadline/armVoteDeadline in
// index.html) — so a host in God Mode had no way to see or adjust them at
// all, even though their own game was actively timing every decision and
// every day's discussion+voting window against those defaults. Fixed by
// gating the fields' visibility on autoPacingOn() — a one-line change,
// since App.stepActDeadline/stepVoteDeadline themselves were never
// mode-gated to begin with.
//
// (Since superseded by a later, further request: "there is no time at all
// in regular game mode — players should know how much time they have to
// decide." Every real decision (voting, night actions, the morning inquiry
// vote) now arms and displays this same countdown in a normally-hosted
// game too — advisory only there, never force-closing anything (see
// armAutoDeadlineMs's decisionTimer flag) — so the minute steppers are now
// relevant, and visible, regardless of God Mode.)
//
// This is a pure setup-screen check — no lobby/game needed. Confirms the
// fields are visible and adjustable both with God Mode off and on.
const { runScenario } = require('../lib/scenario');
const { startServer } = require('../lib/server-runner');
const { createDevice, $, text, teardown } = require('../lib/device');

function fieldsVisible(device) {
  const el = $(device, 'auto-deadline-fields');
  return !!el && el.style.display !== 'none';
}

runScenario('08-godmode-deadline-fields-visible', async (log) => {
  const server = await startServer();
  const host = createDevice(server.baseURL, { label: 'host' });
  try {
    host.App.goLanding('host');

    log.assert(fieldsVisible(host), 'God Mode is off, but the deadline fields are still visible — every game shows players a decision countdown now, not just God Mode');
    log.assert(text(host, 'val-act-deadline') === '2', 'act-deadline starts at its default (2)');
    log.assert(text(host, 'val-vote-deadline') === '5', 'vote-deadline starts at its default (5)');

    log.step('Adjusting both deadlines with God Mode still off...');
    host.App.stepActDeadline(3);
    host.App.stepVoteDeadline(-2);
    log.assert(text(host, 'val-act-deadline') === '5', 'act-deadline actually changed (2 -> 5) even without God Mode');
    log.assert(text(host, 'val-vote-deadline') === '3', 'vote-deadline actually changed (5 -> 3) even without God Mode');

    log.step('Enabling God Mode...');
    host.App.setGodMode(true);
    log.assert(fieldsVisible(host), 'still visible with God Mode on — this is the originally-reported bug, still fixed');
    log.assert(text(host, 'val-act-deadline') === '5', 'the values set earlier carried over (not reset by toggling God Mode)');
    log.assert(text(host, 'val-vote-deadline') === '3', 'same for vote-deadline');

    log.step('Turning God Mode back off...');
    host.App.setGodMode(false);
    log.assert(fieldsVisible(host), 'still visible after turning God Mode back off — no longer tied to the toggle at all');

    await teardown(server, [host]);
  } catch (err) {
    await teardown(server, [host]);
    throw err;
  }
});
