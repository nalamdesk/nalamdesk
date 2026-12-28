import { useEffect, useState } from 'react';

// A handful of pages need no router. CloudFront rewrites every path without
// a dot to index.html.

export interface Place {
    path: string;
    /** What a link carried along, such as the time picked in the directory. */
    state: { slotId?: string; callback?: boolean; step?: 'details'; replaces?: string } | null;
}

const here = (): Place => ({ path: window.location.pathname, state: window.history.state });

export function usePlace(): Place {
    const [place, setPlace] = useState(here);
    useEffect(() => {
        const onPop = () => setPlace(here());
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
    }, []);
    return place;
}

export function navigate(to: string, state: Place['state'] = null, { replace = false } = {}): void {
    window.history[replace ? 'replaceState' : 'pushState'](state, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.scrollTo?.({ top: 0 });
}

/** Link that navigates in place but stays a real link for new tabs and screen readers. */
export function onLinkClick(to: string, state: Place['state'] = null) {
    return (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        navigate(to, state);
    };
}
