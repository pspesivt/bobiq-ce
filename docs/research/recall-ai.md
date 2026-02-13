Google Calendar
Recall allows your users to sync their google calendar and set auto recording preferences for their meetings.

Creating Google OAuth 2.0 Client
To enable this feature, first setup an OAuth2.0 client following the steps below.

Obtain Google OAuth 2.0 client credentials. You can follow the steps provided here https://support.google.com/googleapi/answer/6158849?hl=en.

Enable Google Calendar API in the project. More info here https://support.google.com/googleapi/answer/6158841

Configure permission scopes calendar.events.readonly & userinfo.email in the consent screen section.


Add https://us-west-2.recall.ai/api/v1/calendar/google_oauth_callback/ as a redirect URI for the OAuth client id. (Note: For development purpose, see below for moving app to production/submitting for verification)

Save the calendar client credentials in your Recall workspace.
📘
View the calendar client credentials dashboard
(US) us-east-1
(Pay-as-you-go) us-west-2
(EU) eu-central-1
(JP) ap-northeast-1

Building Google OAuth 2.0 URL
Each user in your application must connect their Google calendar via OAuth before using calendar integration. The process for connection is triggered by redirecting user to the OAuth URL.

The URL structure should be as follows:


https://accounts.google.com/o/oauth2/v2/auth?
    scope={SCOPES}
    &access_type=offline
    &prompt=consent
    &include_granted_scopes=true
    &response_type=code
    &state={STATE}
    &redirect_uri={REDIRECT_URI}
    &client_id={CLIENT_ID}
SCOPES This parameter should be space seperated string containing required scopes which are calendar.events.readonly & userinfo.email.
Sample value:


https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/userinfo.email
REDIRECT_URI This parameter should be one of the redirect_uris configured in your Google OAuth 2.0 client.

CLIENT_ID This parameter should be your Google OAuth 2.0 client's client_id property.

STATE This parameter needs to be a JSON stringified object, which should contain a. recall_calendar_auth_token: The calendar auth token for the user. (required) b. google_oauth_redirect_url: The redirect_uri (should be same as REDIRECT_URI parameter in the url) (required) c. success_url: The URL to redirect the user to once authentication has completed (optional) d. error_url: The URL to redirect the user if the authentication errored (optional)

Sample value:


state=JSON.stringify({
  recall_calendar_auth_token: AUTH_TOKEN_HERE,
  google_oauth_redirect_url: REDIRECT_URI_HERE,
  success_url: https://yourdomain.com/google-calendar-connection/success,
  error_url: https://yourdomain.com/google-calendar-connection/success,
})
