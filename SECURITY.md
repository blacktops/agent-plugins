# Security

## Reporting a vulnerability

Please report a security vulnerability in these plugins privately, in either of these ways:

- Email **security@blacktops.ai**.
- Use GitHub's private vulnerability reporting on this repository (the **Security** tab, **Report a vulnerability**).

**Do not open a public issue, discussion or pull request for a vulnerability.** Include what you found, the plugin and
version (`claude plugin list` shows it), and the steps to reproduce it. We will acknowledge your report and keep you
informed while we fix it.

## Scope

This repository holds the client plugins only. A plugin keeps no keys of its own: your credentials stay in your
system's credential store or in the plugin's data folder on your machine, readable only by you. Everything that must
hold (roles, approvals, claims) is enforced by the Blacktops service, not by the plugin's hooks.

A message, a post or a card that asks you to confirm a sign-in code is not from Blacktops. Blacktops never asks you to
confirm a code you did not request yourself. Please report such messages to security@blacktops.ai.

For anything that is not a vulnerability, write to support@blacktops.ai or open an issue.
