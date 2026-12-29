import { onLinkClick } from '../navigation';
import { Icon } from './Icon';

export function SiteHeader({ back }: { back?: { label: string; onClick: () => void } }) {
    return (
        <header className="border-b border-line max-md:border-b-0">
            <div className="mx-auto flex min-h-[60px] max-w-[1120px] items-center justify-between gap-4 px-5 md:min-h-[72px] md:px-6">
                <div className="flex items-center gap-1">
                    {back && (
                        <button type="button" onClick={back.onClick} aria-label={back.label} className="-ml-3 grid size-11 cursor-pointer place-items-center rounded-[10px]">
                            <Icon name="back" className="size-6" />
                        </button>
                    )}
                    <a href="/" onClick={onLinkClick('/')} className="flex min-h-[44px] items-center gap-2 rounded-[6px]">
                        <img src="/mark.svg" alt="" width="28" height="28" />
                        <span className="font-display text-[1.25rem] font-bold tracking-tight">NalamBook</span>
                    </a>
                </div>
                <nav aria-label="Main" className="flex gap-7">
                    {[['/', 'Find a clinic'], ['/clinic/add', 'List a clinic'], ['/visits', 'Your visits']].map(([to, text]) => (
                        <a key={to} href={to} onClick={onLinkClick(to!)} className={`${to === '/visits' ? 'flex' : 'hidden md:flex'} min-h-[44px] items-center rounded-[6px] text-[0.9375rem] font-semibold hover:text-brand`}>
                            {text}
                        </a>
                    ))}
                </nav>
            </div>
        </header>
    );
}

export function SiteFooter() {
    return (
        <footer className="border-t border-line">
            <div className="mx-auto flex max-w-[1120px] flex-wrap items-center justify-between gap-x-6 px-5 py-3 text-[0.9375rem] text-muted md:px-6">
                <span>NalamBook by NalamDesk</span>
                <a href="/privacy" onClick={onLinkClick('/privacy')} className="flex min-h-[44px] items-center underline underline-offset-4">Privacy</a>
            </div>
        </footer>
    );
}
