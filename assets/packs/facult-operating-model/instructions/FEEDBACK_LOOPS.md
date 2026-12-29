# Feedback loops

Choose an observable result before changing a capability. Identify where a user or a tool consumes it and what a failure would look like there.

For a sync change, use a temporary home. Start with a small canonical source, run the sync, and check the rendered file. Run the sync again and confirm that it plans no further writes. Change the live file and check how the next sync handles the edit.

For an integration, check the receiving system as well as the sender. If you cannot observe the receiver, describe which part of the handoff you verified and which part remains uncertain.
