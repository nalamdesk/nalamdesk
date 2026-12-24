/** Reads a QR code through the camera. Works where the browser has no reader of its own. */
import jsQR from 'jsqr';

/** Resolves with the code's text, or null when stopped. */
export async function scan(video: HTMLVideoElement, stopped: AbortSignal): Promise<string | null> {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    const canvas = document.createElement('canvas');
    const picture = canvas.getContext('2d', { willReadFrequently: true })!;
    try {
        video.srcObject = stream;
        await video.play();
        while (!stopped.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            if (!video.videoWidth) continue;
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            picture.drawImage(video, 0, 0);
            const { data, width, height } = picture.getImageData(0, 0, canvas.width, canvas.height);
            const found = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
            if (found?.data) return found.data;
        }
        return null;
    } finally {
        stream.getTracks().forEach((track) => track.stop());
        video.srcObject = null;
    }
}
