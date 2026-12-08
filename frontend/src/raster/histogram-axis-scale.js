/** Axis transforms for histogram value bins and their share of the full sample. */

/**
 * Fit an axis to the supplied bin edges or the percentages of sampled pixels.
 * Linear ranges include zero for bar heights. Log heights start one decade below
 * the smallest nonempty bin so every positive count has a visible height.
 * @param {{edges:number[],counts:number[],total:number,frequency?:boolean,nice?:boolean}} distribution
 *     Source bin edges and counts, with the full sample count as the percentage denominator.
 * @param {"linear"|"log"} [scale="linear"] Bar-height scale. Raster values use a linear axis.
 * @return {{minimum:number,maximum:number,scale:string,offset:number,position:(value:number)=>number,
 *     valueAt:(fraction:number)=>number,interval:(lower:number,upper:number)=>number[]|null}}
 *     Limits, optional value offset, and conversions between data and plot positions.
 * @throws {RangeError} If the sample cannot supply a finite, nonempty axis.
 */
export function createHistogramAxis(distribution, scale = "linear") {
    const {edges, counts, total, frequency = false, nice = false} = distribution;
    if (!(total > 0)) throw new RangeError("No sampled pixels to display.");
    const log = frequency && scale === "log";
    let minimum = edges[0], maximum = edges.at(-1);
    if (frequency) {
        const heights = counts.filter(count => count > 0).map(count => count / total * 100);
        if (!heights.length) throw new RangeError("No sampled pixels to display.");
        minimum = log ? Math.min(...heights) / 10 : 0;
        maximum = Math.max(...heights);
        if (nice) {
            const power = 10 ** Math.floor(Math.log10(maximum));
            maximum = Math.min(100, [1, 2, 5, 10].find(factor => factor * power >= maximum) * power);
        }
    }
    const transform = log ? Math.log10 : value => value;
    const lower = transform(minimum), span = transform(maximum) - lower;
    if (!Number.isFinite(span) || !(span > 0)) throw new RangeError("Axis range is too small or too large.");
    const position = value => log && value <= 0 ? -Infinity : (transform(value) - lower) / span;
    const valueAt = fraction => log ? 10 ** (lower + fraction * span) : minimum + fraction * span;
    const interval = (start, end) => {
        if ((log && start <= 0) || end <= minimum || start >= maximum) return null;
        return [Math.max(0, position(start)), Math.min(1, position(end))];
    };
    const offset = !log && Math.max(Math.abs(minimum), Math.abs(maximum)) / (maximum - minimum) > 1e5 ? minimum : 0;
    return { minimum, maximum, scale: log ? "log" : "linear", offset, position, valueAt, interval };
}
