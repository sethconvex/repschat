# Coach

## Fix systems, not symptoms

When something goes wrong, find the part of the system that produced it and change that, so the whole class of bug goes away. Don't patch the one case you saw.

For the coach's model this means: don't add a special-case sentence to the prompt or a tool description for each bad reply ("a bare 'give me 30 seconds' during a stretch is for that exercise"). Look for what made the model choose wrong, such as a prompt example that maps a phrase to an action, two tool fields that can disagree, or state the model can't see, and fix that.
