/**
 * Ask again until the answer is yes. `page.waitForFunction` cannot do this for
 * an async question: it takes the promise itself for a yes and asks once.
 */
export async function until(question: () => Promise<unknown>, seconds = 15): Promise<void> {
  const deadline = Date.now() + seconds * 1000
  while (!await question()) {
    if (Date.now() > deadline) throw new Error(`Still no after ${seconds} seconds: ${question}`)
    await Bun.sleep(100)
  }
}
