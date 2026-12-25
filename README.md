# Email Follow-up Agent

Write the follow-up mails of an email outreach campaign: one mail for each recipient of the first mails and each follow-up day. The run waits while a person reviews each mail, and then hands on the mails that the person approved. It sends nothing.

**Configuration.** The start form asks for the campaign and the follow-up days (whole numbers from 1 to 30, one per line; a day entered twice counts once). The calling agent, whose run this is, hands in the recipient list, the first mails with their release and handover records, and the call to action.

**First mails.** They are checked by a copy of the delivery agent's own steps, so a first mail that agent would refuse to send ends the run. Only people whose first mail was handed to the mail connector get follow-ups. More than 50 follow-up mails for one campaign are refused.

**Mails.** Each mail continues from the first mail its recipient received and carries the call to action.

**Review.** After the review the run reads the decision on each mail. An approved mail is handed on at the approved revision, with its text and the subject this agent wrote. A mail that was not approved is not handed on. A note sent with an approval changes nothing. When the review is waived, every mail is handed on. An answer without one decision on each mail ends the run, and nothing is handed on.

**Result.** One bundle for each follow-up day that has a mail to hand on, in the form the delivery agent reads: the mails, their approved revisions, the recipient list and the call to action. Mails that were not approved are not in it.

**Failure modes.** A run ends with one sentence that names the reason when a mail is missing or there twice, names somebody who was not handed in, lacks the call to action, or repeats another mail. The checks hold again after the review for the mails that are handed on. A run also ends that way when an approved text cannot be read. When no mail was approved, nothing is handed on.

## Works with

- The email outreach agent (the first mails and their recipients)
- The email delivery agent (its reading of the first mails, and the form of a bundle)
- Cinatra email artifacts (the kind each mail is filed as)

## Capabilities

- Write one follow-up mail for each recipient and each follow-up day
- Check that the set of mails is complete before the review
- Wait for the review of each mail
- Hand on the approved mails, one bundle for each follow-up day
