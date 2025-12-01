export function pxToPdf(
    { x, y, w = 0, h = 0 }: { x: number; y: number; w?: number; h?: number },
    canvasWidth: number,
    canvasHeight: number,
    pdfPageWidth: number,
    pdfPageHeight: number,
) {
    const pxToPdfX = (x / canvasWidth) * pdfPageWidth;
    const pxToPdfW = (w / canvasWidth) * pdfPageWidth;
    // Y: flip
    const topPx = y; // y from top
    const pdfY = pdfPageHeight - (topPx / canvasHeight) * pdfPageHeight - (h / canvasHeight) * pdfPageHeight;
    const pdfH = (h / canvasHeight) * pdfPageHeight;
    return { x: pxToPdfX, y: pdfY, w: pxToPdfW, h: pdfH };
}
