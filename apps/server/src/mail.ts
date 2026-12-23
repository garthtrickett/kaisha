/** Outgoing email. Without SMTP configured, messages are printed to the console. */
import nodemailer from "nodemailer";

export type Mail = Readonly<{ to: string; subject: string; text: string }>;
export type SendMail = (mail: Mail) => Promise<void>;

export function createMailer(smtpUrl: string | undefined, from: string): SendMail {
  if (!smtpUrl) {
    return async (mail) => console.log(`\n[no SMTP] To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`);
  }
  const transport = nodemailer.createTransport(smtpUrl);
  return async (mail) => {
    await transport.sendMail({ from, ...mail });
  };
}
