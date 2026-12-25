# Email Follow-up Agent

Write the follow-up mails of an email outreach campaign: one mail for each recipient of the first mails and each follow-up day. The run waits while a person reviews each mail, and then hands on the mails that the person approved. It sends nothing.

**Configuration.** The start form asks for the campaign and the follow-up days (whole numbers from 1 to 30, one per line; a day entered twice counts once). The calling agent, whose run this is, hands in the saved recipient list, the saved and the released first mails, the record of which were handed to the mail connector, and the call to action.

**First mails.** They are read and checked by a copy of the delivery agent's own steps, so a first mail that agent would refuse to send ends the run. Only people whose first mail was handed to the mail connector get follow-ups. More than 50 follow-up mails for one campaign are refused.

**Mails.** Each mail continues from the first mail its recipient received, carries the call to action, and arrives as a separate mail.

**Review.** A person reviews each mail in the application while the run waits. The run then reads the decision on each mail. An approved mail is handed on at the approved revision, with the text of that revision and the subject this agent wrote. A mail that was not approved is not handed on. A note sent with an approval changes nothing. When the review is waived, every mail is handed on. An answer that does not state one decision on each mail ends the run, and nothing is handed on.

**Result.** One bundle for each follow-up day that has a mail to hand on, in the form the delivery agent reads: the mails, the approved revision of each, the recipient list and the call to action. The run hands on nothing else: no reference to the saved record of all written mails, which also holds the mails that were not approved.

**Failure modes.** A run ends with one sentence that names the reason when a mail is missing or there twice, names somebody who was not handed in, lacks the call to action, or repeats the text of another mail. The same checks hold again after the review for the mails that are handed on, because a mail can be made again during the review. A run also ends that way when an approved text cannot be read. When no mail was approved, the run closes with a sentence that says so.

## Works with

- The email outreach agent (the first mails and their recipients)
- The email delivery agent (its reading of the first mails, and the form of the bundle of one day)
- Cinatra email artifacts (the kind each mail is filed as)

## Capabilities

- Write one follow-up mail for each recipient and each follow-up day
- Continue from the first mail each person received
- Check that the set of mails is complete before the review
- Wait for the review of each mail
- Hand on the approved mails, one bundle for each follow-up day
