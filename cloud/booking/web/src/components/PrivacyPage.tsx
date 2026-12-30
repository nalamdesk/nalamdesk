import { useEffect } from 'react';

const SECTIONS = [
    ['Your name, phone number and reason', 'They are locked on your device so that only the clinic you choose can read them. NalamBook passes on the locked copy and deletes it after 48 hours if the clinic has not collected it.'],
    ['Your visit', 'We keep the reference, the clinic, the time and whether it is confirmed, without your name. A request the clinic has not confirmed is removed after 48 hours, a confirmed one the day after the visit.'],
    ['Your phone number', 'To stop one number from filling a clinic’s day, we keep a scrambled code made from it until the clinic answers. For a confirmed visit we keep it until the visit record is removed, so that only someone who knows your number can cancel it.'],
    ['If you log in', 'Logging in is optional, with Google or with your mobile number. With Google, the login page loads Google’s sign-in button, and Google tells us who you are; we keep only a scrambled code made from your Google account ID, not your name or email address. Those are saved in your browser only, to show who is logged in, until you log out. With a mobile number, it is used to send the code by SMS or on WhatsApp, through Amazon Web Services; on WhatsApp, Meta also receives it. We keep only a scrambled code made from it. For visits booked while you are logged in, or with that number, we keep the clinic, date, time and status until you delete your history. Never the patient’s name or reason. A cookie keeps you logged in for 90 days.'],
    ['Adding or claiming a clinic', 'A clinic’s name, speciality, address and phone number are shown once we have checked them. Your own name and number are read only by the person checking, and are deleted when the clinic is published or your claim or report is closed.'],
    ['This device', 'The clinic and time of your visits are saved in this browser so you can find them again. You can remove each one. If you log in with your mobile number, it is also saved here until you log out.']
] as const;

export function PrivacyPage() {
    useEffect(() => {
        document.title = 'Privacy · NalamBook';
    }, []);
    return (
        <div className="mx-auto w-full max-w-[640px] px-5 py-4 md:py-12">
            <h1 className="text-[2rem] font-extrabold leading-tight">Privacy</h1>
            {SECTIONS.map(([title, text]) => (
                <section key={title} className="mt-7">
                    <h2 className="text-lg font-bold">{title}</h2>
                    <p className="mt-1.5 text-body">{text}</p>
                </section>
            ))}
            <p className="mt-7 text-[0.9375rem] text-muted">State, district and taluk names come from the Government of India’s Local Government Directory. PIN code areas come from GeoNames (CC BY 4.0).</p>
        </div>
    );
}
