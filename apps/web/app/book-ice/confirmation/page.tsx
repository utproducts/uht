'use client';

/*
  BOOK ICE - CONFIRMATION. Reached three ways:
    - back from Stripe after a card booking (session_id + slot_id)
    - directly after a pay-later reservation (slot_id only)
    - back from Stripe after paying a pay-later balance via the pay link
  The API settles payment server-side on the booking fetch; this page just
  renders the slot row (snake_case fields - mapping them wrong crashed this
  page for every customer until Dec 2026).
*/

import { useState, useEffect } from 'react';

const API_BASE = 'https://uht.chad-157.workers.dev/api/ice-booking';

interface BookingDetails {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
  duration_minutes: number;
  price_cents: number;
  booked_by_name: string | null;
  booked_by_email: string | null;
  status: string;
  pay_later: number;
  paid_at: string | null;
  venue_name?: string | null;
}

export default function BookIceConfirmation() {
  const [booking, setBooking] = useState<BookingDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const slotId = params.get('slot_id');
    const sessionId = params.get('session_id');

    if (!slotId) {
      setError('No booking reference found.');
      setLoading(false);
      return;
    }

    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
    fetch(`${API_BASE}/booking/${encodeURIComponent(slotId)}${qs}`)
      .then((r) => r.json())
      .then((json) => {
        if (json.success && json.data) {
          setBooking(json.data);
        } else {
          setError('Could not find your booking. Please contact us.');
        }
        setLoading(false);
      })
      .catch(() => {
        setError('Unable to load booking details. Please contact us.');
        setLoading(false);
      });
  }, []);

  const fmt = (t: string | null | undefined) => {
    if (!t) return '';
    const [h, m] = t.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-gray-900 via-gray-800 to-gray-900 flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-cyan-400" />
      </div>
    );
  }

  if (error || !booking) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-gray-900 via-gray-800 to-gray-900 flex items-center justify-center px-4">
        <div className="bg-white rounded-2xl shadow-lg p-8 max-w-md w-full text-center">
          <h2 className="text-xl font-bold text-gray-900 mb-2">Something went wrong</h2>
          <p className="text-gray-600 mb-6">{error || 'Could not load this booking.'}</p>
          <a
            href="/book-ice"
            className="inline-block py-3 px-6 bg-cyan-600 hover:bg-cyan-700 text-white font-bold rounded-xl transition"
          >
            Back to Book Ice
          </a>
        </div>
      </div>
    );
  }

  const unpaid = !!booking.pay_later && !booking.paid_at && booking.status === 'booked';
  const price = `$${((booking.price_cents || 0) / 100).toFixed(0)}`;
  const payUrl = `${API_BASE}/pay/${booking.id}`;

  const dateLabel = new Date(booking.date + 'T12:00:00').toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });

  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-900 via-gray-800 to-gray-900">
      {/* Hero */}
      <div className="relative py-16 sm:py-24">
        <div className="absolute inset-0 overflow-hidden">
          <div className={`absolute inset-0 bg-gradient-to-r ${unpaid ? 'from-amber-900/40 to-cyan-900/40' : 'from-green-900/40 to-cyan-900/40'}`} />
        </div>
        <div className="relative max-w-4xl mx-auto px-4 text-center">
          <div className={`mx-auto mb-6 w-16 h-16 rounded-full flex items-center justify-center ${unpaid ? 'bg-amber-400/20 border-2 border-amber-400' : 'bg-green-400/20 border-2 border-green-400'}`}>
            <svg className={`w-8 h-8 ${unpaid ? 'text-amber-400' : 'text-green-400'}`} fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              {unpaid
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />}
            </svg>
          </div>
          <h1 className="text-4xl sm:text-5xl font-extrabold text-white mb-4">
            {unpaid ? 'Ice Time Reserved!' : 'Booking Confirmed!'}
          </h1>
          <p className="text-xl max-w-2xl mx-auto text-green-100">
            {unpaid
              ? `Your slot is locked in. Payment of ${price} is due before you take the ice - pay online below whenever you're ready.`
              : 'Your ice time has been reserved and payment processed successfully.'}
          </p>
        </div>
      </div>

      {/* Booking Details Card */}
      <div className="max-w-lg mx-auto px-4 pb-20 -mt-8">
        <div className="bg-white rounded-2xl shadow-lg p-6">
          <h3 className="text-lg font-bold text-gray-900 mb-4">Booking Details</h3>

          <div className="space-y-3 text-sm">
            <div className="flex justify-between py-2 border-b border-gray-100">
              <span className="text-gray-500">Date</span>
              <span className="font-medium text-gray-900">{dateLabel}</span>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <span className="text-gray-500">Time</span>
              <span className="font-medium text-gray-900">
                {fmt(booking.start_time)} - {fmt(booking.end_time)}
              </span>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <span className="text-gray-500">Duration</span>
              <span className="font-medium text-gray-900">{booking.duration_minutes} minutes</span>
            </div>
            <div className="flex justify-between py-2 border-b border-gray-100">
              <span className="text-gray-500">Location</span>
              <span className="font-medium text-gray-900">{booking.venue_name || 'Rosemont Outdoor Rink'}</span>
            </div>
            {booking.booked_by_name && (
              <div className="flex justify-between py-2 border-b border-gray-100">
                <span className="text-gray-500">Booked By</span>
                <span className="font-medium text-gray-900">{booking.booked_by_name}</span>
              </div>
            )}
            {booking.booked_by_email && (
              <div className="flex justify-between py-2 border-b border-gray-100">
                <span className="text-gray-500">Email</span>
                <span className="font-medium text-gray-900">{booking.booked_by_email}</span>
              </div>
            )}
            <div className="flex justify-between py-2">
              <span className="text-gray-500">{unpaid ? 'Payment Due' : 'Amount Paid'}</span>
              <span className={`font-bold text-base ${unpaid ? 'text-amber-600' : 'text-green-600'}`}>
                {price}
              </span>
            </div>
          </div>

          {unpaid ? (
            <>
              <a
                href={payUrl}
                className="mt-6 block w-full py-3 px-6 bg-[#003e79] hover:bg-[#002d5a] text-white font-bold rounded-xl transition text-center"
              >
                Pay {price} Online Now
              </a>
              <div className="mt-4 bg-amber-50 rounded-xl p-4">
                <p className="text-sm text-amber-800">
                  No need to pay this minute - your confirmation
                  email{booking.booked_by_email ? <> (sent to <strong>{booking.booked_by_email}</strong>)</> : null} has
                  this same payment link, so you can come back and pay anytime.
                </p>
              </div>
            </>
          ) : (
            <div className="mt-6 bg-cyan-50 rounded-xl p-4">
              <p className="text-sm text-cyan-800">
                A confirmation email has been sent{booking.booked_by_email ? <> to <strong>{booking.booked_by_email}</strong></> : null}.
                Please save this for your records.
              </p>
            </div>
          )}

          {/* Actions */}
          <div className="mt-6 flex flex-col sm:flex-row gap-3">
            <a
              href="/book-ice"
              className="flex-1 py-3 px-6 bg-cyan-600 hover:bg-cyan-700 text-white font-bold rounded-xl transition text-center"
            >
              Book Another Time
            </a>
            <a
              href="/"
              className="flex-1 py-3 px-6 bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold rounded-xl transition text-center"
            >
              Back to Home
            </a>
          </div>
        </div>

        {/* Info */}
        <div className="mt-8 text-center">
          <p className="text-sm text-gray-400">
            Questions about your booking? Contact us at{' '}
            <a href="mailto:info@ultimatetournaments.com" className="text-cyan-400 hover:text-cyan-300">
              info@ultimatetournaments.com
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}
