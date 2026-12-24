# Email Follow-up Agent

Write the follow-up mails of an email outreach campaign: one mail for each recipient of the first mails and each follow-up day. The run waits while a person reviews each mail, and then hands on the reviewed mails. It sends nothing.

**This version** ends every run with one sentence before it writes: the step that reads the first mails comes with the next version. The steps after it are in place and are described here.

**Configuration.** The start form asks for the campaign and the follow-up days (whole numbers from 1 to 30, one per line; a day entered twice counts once). No credential setup is needed.

**Mails.** Each mail continues from the first mail its recipient received, carries the call to action, and arrives as a separate mail.

**Review.** The application opens its own review of each mail while the run waits. With several mails the run gets the answer of the last review only: when that is a decline, or an approval of a mail that was written again, the run hands nothing on. A mail declined or written again earlier in the same review is not seen by this agent and stays in the bundle; the application's publish check refuses a send in the same run after a decline.

**Result.** One bundle for each follow-up day, in the form the delivery agent reads: the mails, the filed revision of each, the recipient list and the call to action.

**Failure modes.** A run ends with one sentence that names the reason when a mail is missing or there twice, names somebody who was not handed in, lacks the call to action, or repeats the text of another mail. This happens before the review.

## Works with

- The email outreach agent (the first mails and their recipients)
- The email delivery agent (the form of the bundle of one day)
- Cinatra email artifacts (the kind each mail is filed as)

## Capabilities

- Write one follow-up mail for each recipient and each follow-up day
- Continue from the first mail each person received
- Check that the set of mails is complete before the review
- Wait for the review of each mail
- Hand on one bundle for each follow-up day
