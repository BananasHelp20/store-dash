# Instructor

Open **Instructor** in Store Dash. Create a named list for a session, add tasks with short labels, and add multiline subtask instructions beneath them. Unchecked tasks are the instructions still awaiting work. Open a list and copy its address to return to the same session.

An agent can read a list through the authenticated site or through its JSON routes using the same browser login.

| Route | Returns |
| --- | --- |
| `GET /api/instructor/lists` | List IDs and names |
| `GET /api/instructor/lists/{list_id}` | The list and its items in creation order |

An item with a null `parent_id` is a main task. Its subtasks reference its `id` and carry the multiline instruction in `text`. Use the main task's `done` flag to find unfinished work. The Dashboard keeps the lists available for the session that opens them.
