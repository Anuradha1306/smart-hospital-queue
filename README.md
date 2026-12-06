# CareQueue

CareQueue is a hospital token and queue management prototype for a DSA project. Patients can create and track tokens. Reception staff can manage an independent queue for each doctor. The DSA simulator uses fictional tokens and does not write to the database.

## Run locally

Install Node.js 24 or newer. Open a terminal in this folder and run:

```sh
npm start
```

Open <http://127.0.0.1:3000>. No npm packages need to be installed. SQLite is built into Node.js and the database is created automatically in `data/`. The Patients and Reception tabs can be opened in separate browser tabs for a live demonstration.

| Staff field | Local demo value |
| --- | --- |
| Username | `reception` |
| Password | `queue-demo-2026` |

This is a local teaching prototype. Use fictional patient details. The shared demo account uses an in-memory session. Real deployment would require individual staff accounts, HTTPS, and controls for handling patient data. Set `STAFF_PASSWORD` to override the demo password. `PORT`, `HOST`, and `HOSPITAL_DB` are optional settings.

## Copy to GitHub

Extract the ZIP and open the `smart-hospital-queue` folder. Upload its **contents** to the root of a new GitHub repository, preserving the `public/` folder. Include `.gitignore`. Do not commit the generated `data/` folder. GitHub stores the code. To run the website, start the Node server locally or use a host that can run Node with persistent storage.

## Demo walkthrough

1. Under My account, create a patient account using fictional details. Generate three tokens for the same doctor and open their tracking pages from My account.
2. Sign in under Reception and assign priority to the third token. Observe the change on the other patients' tracking pages.
3. Call the next token, mark it missed, and requeue it. It returns to the end of the regular queue. Call another token, start the consultation, and complete it.
4. Cancel a waiting token from its tracking page. Pause the queue and check that the patient page still shows the token and indicates the queue is paused.
5. Open DSA demo and compare the linked FIFO queue, heap array, and upcoming service order while changing priority and cancelling tokens.

## DSA implementation

| Structure or algorithm | Where it is used | Cost |
| --- | --- | --- |
| Singly linked list | Regular FIFO queue and token history in `structures.js` and `store.js` | Append and dequeue O(1), traversal O(n) |
| Binary heap | Priority ordering in `structures.js`. Higher priority first, earlier queue entry first for ties. | Push and pop O(log p) for p priority tokens |
| Hash map | Staff exact-token search in `store.js` | Build O(n), then expected O(1) lookup |
| Specialty tree | Hospital → specialty → doctor traversal in `structures.js` and `server.js` | O(d) build and traversal for d doctors |
| Linear search | Partial-name and specialty matching in `server.js` | O(d) doctor comparisons |
| Merge sort | Sort the doctor list by wait estimate or name in `structures.js` | O(d log d) comparisons |

SQLite is the source of truth. For this project-sized prototype, the server reconstructs the queue data structures from the doctor's waiting records when it needs the current order. Materializing the complete service order costs O(n + p log p) after records are fetched in queue-entry order. Cancellation changes one record through its indexed ID or tracking key. The next queue calculation excludes that record. SQLite transactions and a unique index enforce a single active token per doctor.

The wait estimate uses up to five recent consultations lasting at least one minute, plus a per-doctor default when there is insufficient history. The estimate accounts for queued tokens ahead and the remaining time of any active consultation. It is an approximate range.

Live updates send a change signal through SSE. Each page reloads only its relevant queue data. Tracking pages refresh periodically for time estimates, and all live pages poll if the connection drops. Booking, tracking, and cancelling a token require a patient session. Each token is assigned to its owner, and the server verifies ownership. Passwords are stored as salted scrypt hashes. Authorized reception staff can still view records needed for queue management. Patient accounts persist in SQLite, while sessions reset when the server restarts.

The database is migrated automatically. Tokens created before patient sign-in stay visible to reception and are not accessible by patient accounts. Book a new token after signing in.

## Patient notifications

My account shows each patient their own saved called, missed, doctor availability, and queue pause/resume notifications, along with estimated waiting times for active tokens. Keep the token tracking page open for live desktop alerts. In-page alerts appear when a token is next or has one waiting token ahead, when estimated wait reaches roughly five minutes or less, when reception calls, cancels, or marks a token missed, and when a doctor becomes unavailable or a queue pauses or resumes. On a supported desktop browser, select **Enable desktop alerts**, then allow notifications when prompted. Desktop alerts can appear while the tracking tab is in the background. This feature does not send SMS, email, or alerts after the tracking page closes.

## Additional features

- **QR Code Token Tracking**: Each token displays a self-hosted SVG QR code encoding its live tracking URL, with SVG download, link copy, and quick QR/key lookup in My account.
- **Multiple Doctor Availability Dashboard**: Both the Doctors directory and Reception dashboard show all doctors with `Available`, `Busy`, `On break`, and `Unavailable` statuses, waiting patient counts, and live status controls for reception.
- **Advance Appointment Booking**: Patients can choose a department, doctor, date, and available time slot under **Appointments** to receive a confirmation code (`APT-xxx`), kept completely separate from walk-in queues. Reception can view upcoming appointments and manage arrivals (`Arrived`, `Completed`, `No-show`, `Cancelled`).
- **Hospital Analytics Dashboard**: Reception includes live KPIs (served today, currently waiting, average waiting time, average consultation duration, cancelled tokens) plus SVG charts for peak hospital hours and doctor-wise volume.

## Verify

```sh
npm test
```

The tests cover sorting, authorization, token idempotency, SSE, priority tie-breaking, independent queues, cancellation, missed-token requeue, paused/busy/on-break queues, appointment booking and arrival management, hospital analytics, QR code generation, enhanced notification transitions, consultation completion, and recovery after a server restart.
