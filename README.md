# Email Follow-up Agent

Write the follow-up mails of an email outreach campaign: one mail for each recipient of the first mails and each follow-up day. The run waits while a person reviews each mail, and then hands on the reviewed mails. It sends nothing.

**Configuration.** The start form asks for the campaign and the follow-up days (whole numbers from 1 to 30, one per line; a day entered twice counts once). The calling agent, whose run this is, hands in the saved recipient list, the saved and the released first mails, the record of which were handed to the mail connector, and the call to action.

**First mails.** They are read and checked by a copy of the delivery agent's own steps, so a first mail that agent would refuse to send ends the run. Only people whose first mail was handed to the mail connector get follow-ups. More than 50 follow-up mails for one campaign are refused.

**Mails.** Each mail continues from the first mail its recipient received, carries the call to action, and arrives as a separate mail.

**Review.** A person reviews each mail in the application while the run waits. Mails are handed on only when the answer the run gets approves the filed revision of every mail and carries no typed words. After a review that answer names one mail only. A review of two or more mails therefore ends in a refusal, also when each one was approved, until Cinatra core gives the run the decision on each mail. A waived review names every mail, and all are handed on.

**Result.** One bundle for each follow-up day, in the form the delivery agent reads: the mails, the filed revision of each, the recipient list and the call to action.

**Failure modes.** A run ends with one sentence that names the reason when a mail is missing or there twice, names somebody who was not handed in, lacks the call to action, or repeats the text of another mail.

## Works with

- The email outreach agent (the first mails and their recipients)
- The email delivery agent (its reading of the first mails, and the form of the bundle of one day)
- Cinatra email artifacts (the kind each mail is filed as)

## Capabilities

- Write one follow-up mail for each recipient and each follow-up day
- Continue from the first mail each person received
- Check that the set of mails is complete before the review
- Wait for the review of each mail
- Hand on one bundle for each follow-up day
