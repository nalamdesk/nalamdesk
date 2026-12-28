import { useEffect } from 'react';
import { SiteFooter, SiteHeader } from './components/Chrome';
import { ClinicPage } from './components/ClinicPage';
import { FindPage } from './components/FindPage';
import { PrivacyPage } from './components/PrivacyPage';
import { VisitPage } from './components/VisitPage';
import { VisitsPage } from './components/VisitsPage';
import { usePlace } from './navigation';

/** `/`, `/<clinic>`, `/booking/<ref>`, `/visits` (and `/booking`), `/privacy`. */
export function App() {
    const place = usePlace();
    const [, first = '', second] = place.path.split('/');
    const clinic = first && !['booking', 'visits', 'privacy'].includes(first) ? decodeURIComponent(first) : null;

    useEffect(() => {
        if (!first) document.title = 'NalamBook · Book a clinic visit';
    }, [first]);

    return (
        <div className="flex min-h-dvh flex-col">
            <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-[6px] focus:bg-surface focus:px-3 focus:py-2">
                Skip to content
            </a>
            {clinic ? (
                <ClinicPage key={clinic} slug={clinic} place={place} />
            ) : (
                <>
                    <SiteHeader />
                    <main id="main" className="flex-1">
                        {first === 'booking' && second ? <VisitPage key={second} reference={decodeURIComponent(second)} />
                            : first === 'booking' || first === 'visits' ? <VisitsPage />
                                : first === 'privacy' ? <PrivacyPage />
                                    : <FindPage />}
                    </main>
                </>
            )}
            <SiteFooter />
        </div>
    );
}
